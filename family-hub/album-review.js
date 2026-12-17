"use strict";

// A scan is read-only. Only a current, owner-bound suggestion can be applied.
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const familyShare = require('./family-share');
const ROOT = '/api/family/photos/album-review';
const jobTTL = 6 * 3600 * 1000;
const maxPhotos = 50000;
const LEGACY_PAGE = 48;
const DEFAULT_BATCH_SIZE = 24;
const MAX_BATCH_SIZE = 30;
const MAX_COMPLETED_REQUESTS = 100;
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { reviewStatus: status }); };
const hash = value => createHash('sha256').update(value).digest('hex');
const jobKey = (userId, owner, kind, source = '') => hash(JSON.stringify([userId, owner, kind, source]));
const bindingId = snap => hash(JSON.stringify([snap.userId, snap.immichUserId, snap.updatedAt, snap.keyHash]));
const expired = job => Date.now() - (job.scannedAt ?? job.touched) >= jobTTL;
const transient = () => ({deferred:new Map(),batchMaps:new Map(),deferSeq:0,completedRequests:new Map()});

const isNonEmptyStr = value => typeof value === 'string' && value.length > 0;
const isNonNegInt = value => Number.isInteger(value) && value >= 0;
const featureUserDir = userId => hash(String(userId));
const featureKey = (userId, owner, kind, binding, source = '', albumIds = []) => {
  const sorted = Array.isArray(albumIds) ? [...albumIds].filter(isNonEmptyStr).sort() : [];
  return hash(JSON.stringify(kind === 'family' ? [userId, owner, 'family', source, binding, sorted] : [userId, owner, 'pets', binding, sorted]));
};

function projectAlbum(a) {
  return {
    id: a.id,
    ...(a.name !== undefined ? { name: a.name } : {}),
    ...(a.canAdd !== undefined ? { canAdd: Boolean(a.canAdd) } : {}),
    ...(Number.isFinite(a.count) ? { count: a.count } : {}),
    ...(a.shared !== undefined ? { shared: Boolean(a.shared) } : {}),
  };
}
function projectItem(x) {
  return {
    ticket: x.ticket,
    id: x.id,
    to: x.to,
    from: x.from ?? null,
    inTarget: Boolean(x.inTarget),
    inOther: Boolean(x.inOther),
    action: x.action,
    ...(x.date !== undefined ? { date: x.date } : {}),
    ...(x.score !== undefined ? { score: Number.isFinite(x.score) ? x.score : null } : {}),
  };
}
function validItem(x, targets) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  if (!isNonEmptyStr(x.id) || !isNonEmptyStr(x.ticket) || !targets.includes(x.to)) return false;
  if (x.from != null && (!isNonEmptyStr(x.from) || !targets.includes(x.from) || x.from === x.to)) return false;
  if (!['add', 'move', 'unlink'].includes(x.action)) return false;
  if (x.inTarget !== undefined && typeof x.inTarget !== 'boolean') return false;
  if (x.inOther !== undefined && typeof x.inOther !== 'boolean') return false;
  if (x.date !== undefined && typeof x.date !== 'string') return false;
  if (x.score !== undefined && x.score !== null && !Number.isFinite(x.score)) return false;
  if (x.action === 'add' && (x.from || x.inTarget)) return false;
  if (x.action === 'move' && (!x.from || x.inTarget)) return false;
  if (x.action === 'unlink' && (!x.from || !x.inTarget)) return false;
  return true;
}

// 可重建的短期缓存，不备份特征或任务上下文。长期反馈仍由 hub DB 备份。
function reviewStore(dir) {
  const file = key => path.join(dir, `${key}.json`);
  const remove = key => { try { fs.rmSync(file(key), {force:true}); } catch { /* 非关键缓存清理失败不阻断服务 */ } };
  const removeStrict = key => {
    const dest = file(key);
    try { fs.rmSync(dest, {force:true}); } catch {
      fail('无法清理旧扫描快照，已中止写入以防状态不一致，请重试。', 503);
    }
    if (fs.existsSync(dest)) fail('无法清理旧扫描快照，已中止写入以防状态不一致，请重试。', 503);
  };
  function save(job) {
    const {id,userId,owner,kind,source,scope,rev,binding,configFingerprint,scannedAt,
      processed,total,skipped,items,albums,targets} = job;
    const data = {
      version:1,status:'ready',id,userId,owner,kind,rev,binding,configFingerprint,scannedAt,
      runtime:job.runtime, referenceVersion:job.referenceVersion, mode:job.mode,
      needsRecompare:job.needsRecompare===true,
      referenceMembers:job.referenceMembers,
      processed: isNonNegInt(processed) ? processed : 0,
      total: isNonNegInt(total) ? total : 0,
      skipped: isNonNegInt(skipped) ? skipped : 0,
      targets: Array.isArray(targets) ? [...targets] : [],
      albums: Array.isArray(albums) ? albums.map(projectAlbum) : [],
      items: Array.isArray(items) ? items.map(projectItem) : [],
      ...(kind==='family' ? { source, scope: scope ? { source:scope.source, rev:scope.rev, configFingerprint:scope.configFingerprint, albums:[...scope.albums] } : undefined } : {}),
    };
    const dest = file(jobKey(userId,owner,kind,source)), tmp = `${dest}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
      fs.renameSync(tmp,dest);
    } catch {
      console.warn('相册扫描缓存写入失败');
    } finally {
      try { fs.rmSync(tmp,{force:true}); } catch {}
    }
  }
  function load() {
    const jobs = new Map();
    let entries;
    try {
      if (!fs.existsSync(dir)) return jobs;
      entries = fs.readdirSync(dir);
    } catch {
      console.warn('相册扫描缓存目录不可读，已降级为空缓存');
      return jobs;
    }
    for (const name of entries) {
      if (/^[a-f0-9]{64}\.json\.[a-f0-9-]+\.tmp$/.test(name)) {
        try { fs.rmSync(path.join(dir,name),{force:true}); } catch {}
        continue;
      }
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const key = name.slice(0,-5);
      let j;
      try { j = JSON.parse(fs.readFileSync(file(key),'utf8')); } catch { /* 缓存损坏时按未扫描处理 */ }
      const targetsOk = Array.isArray(j?.targets) && [1,2].includes(j.targets.length) &&
        j.targets.every(isNonEmptyStr) && new Set(j.targets).size===j.targets.length;
      const albumsOk = targetsOk && Array.isArray(j.albums) && j.albums.length===j.targets.length &&
        j.albums.every((a,i)=>a && typeof a==='object' && !Array.isArray(a) && a.id===j.targets[i] &&
          (a.name===undefined || typeof a.name==='string') &&
          (a.canAdd===undefined || typeof a.canAdd==='boolean') &&
          (a.shared===undefined || typeof a.shared==='boolean') &&
          (a.count===undefined || Number.isFinite(a.count)));
      const itemsOk = targetsOk && Array.isArray(j.items) && j.items.every(x=>validItem(x,j.targets));
      const familyOk = j?.kind!=='family' || (
        isNonEmptyStr(j.source) && j.scope && typeof j.scope==='object' && !Array.isArray(j.scope) &&
        j.source===j.scope.source && j.rev===j.scope.rev && j.configFingerprint===j.scope.configFingerprint &&
        Array.isArray(j.scope.albums) && JSON.stringify(j.targets)===JSON.stringify(j.scope.albums) &&
        albumsOk && j.albums.every(a=>a.canAdd===true && a.shared===true) &&
        itemsOk && j.items.every(x=>!x.from && !x.inTarget && !x.inOther && x.action==='add')
      );
      if (!j || typeof j!=='object' || Array.isArray(j) || j.version!==1 || j.status!=='ready' ||
          !isNonEmptyStr(j.id) || !isNonEmptyStr(j.userId) || !isNonEmptyStr(j.owner) ||
          !isNonEmptyStr(j.rev) || !isNonEmptyStr(j.binding) || !isNonEmptyStr(j.configFingerprint) ||
          !['family','pets','people'].includes(j.kind) || (j.kind!=='family' && j.source!==undefined) ||
          key!==jobKey(j.userId,j.owner,j.kind,j.source) ||
          !Number.isFinite(j.scannedAt) || j.scannedAt<=0 || j.scannedAt>Date.now() || expired(j) ||
          (j.processed!==undefined && !isNonNegInt(j.processed)) ||
          (j.total!==undefined && !isNonNegInt(j.total)) ||
          (j.skipped!==undefined && !isNonNegInt(j.skipped)) ||
          !targetsOk || !albumsOk || !itemsOk || !familyOk) {
        remove(key); continue;
      }
      jobs.set(key,{
        id:j.id, userId:j.userId, owner:j.owner, kind:j.kind, rev:j.rev, binding:j.binding,
        configFingerprint:j.configFingerprint, scannedAt:j.scannedAt,
        runtime:typeof j.runtime==='string'?j.runtime:undefined,
        referenceVersion:typeof j.referenceVersion==='string'?j.referenceVersion:undefined,
        needsRecompare:j.needsRecompare===true,
        referenceMembers:Array.isArray(j.referenceMembers) && j.referenceMembers.length===j.targets.length &&
          j.referenceMembers.every((ids,i)=>Array.isArray(ids) && ids.length===j.albums[i].count &&
            ids.every(id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)) && new Set(ids).size===ids.length)
          ? j.referenceMembers : undefined,
        mode:['incremental','full'].includes(j.mode)?j.mode:undefined,
        processed:j.processed ?? 0, total:j.total ?? 0, skipped:j.skipped ?? 0,
        targets:[...j.targets],
        albums:j.albums.map(projectAlbum),
        items:j.items.map(projectItem),
        ...(j.kind==='family' ? {
          source:j.source,
          scope:{source:j.scope.source,rev:j.scope.rev,configFingerprint:j.scope.configFingerprint,albums:[...j.scope.albums]},
        } : {}),
        key,state:'ready',touched:j.scannedAt,...transient(),
      });
    }
    return jobs;
  }
  return {load,save,remove,removeStrict};
}
function clampBatchSize(raw) {
  if (raw == null || raw === '') return DEFAULT_BATCH_SIZE;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, parsed);
}
const petDir = process.env.PET_REVIEW_DIR;
const models = process.env.PET_MODEL_DIR;
const petScripts = ['worker.py', 'recognition.py', 'features.py'];
const petModels = ['yolov10n', 'dinov2-small'];
function petReady(dir = petDir, weights = models) {
  return !!(dir && weights && petScripts.every(name => fs.existsSync(path.join(dir, name))) &&
    petModels.every(m => fs.existsSync(path.join(weights, m, 'onnx', 'model.onnx'))));
}

// 发布解包会改写脚本时间戳；只按内容使增量基线失效。大模型仍由 worker 核对完整摘要。
function petRuntime(dir = petDir, weights = models) {
  if (!petReady(dir, weights)) return '';
  const scripts = petScripts.map(name => hash(fs.readFileSync(path.join(dir, name))));
  const stamps = petModels.map(name => {
    const { size, mtimeMs } = fs.statSync(path.join(weights, name, 'onnx', 'model.onnx'));
    return [size, mtimeMs];
  });
  return hash(JSON.stringify([scripts, stamps]));
}
const referenceVersion = selected => hash(JSON.stringify(selected.map(a=>[a?.id,a?.name,a?.count,a?.updatedAt,a?.shared])));

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS subject_pairs (
    owner TEXT NOT NULL, kind TEXT NOT NULL, rev TEXT NOT NULL, settings TEXT NOT NULL,
    PRIMARY KEY(owner, kind));
    CREATE TABLE IF NOT EXISTS subject_feedback (
    owner TEXT NOT NULL, pair TEXT NOT NULL, asset TEXT NOT NULL, choice TEXT NOT NULL,
    PRIMARY KEY(owner,pair,asset));`);
}
function pairs(db, owner) {
  return db.prepare('SELECT kind, rev, settings FROM subject_pairs WHERE owner=?').all(owner)
    .map(x => ({kind:x.kind, rev:x.rev, ...JSON.parse(x.settings)}));
}
function managed(db, owner, albumId) {
  return pairs(db, owner).some(p => p.albums.includes(albumId));
}
function pairKey(p) { return JSON.stringify(p.source ? ['family', p.source, p.albums] : [p.kind, p.albums, p.people]); }
// 家人路径只按「本人可见的相册 ID」投影查询配置：不加载他人完整设置，未共享相册的 ID 不会被取出。
function visibleIn(db, sql, args, albumIds) {
  const ids = [...new Set((albumIds || []).filter(id => typeof id === 'string' && id))];
  if (!ids.length) return [];
  return db.prepare(sql.replace('%IDS%', ids.map(() => '?').join(','))).all(...args, ...ids);
}
function petAlbumsAmong(db, viewer, albumIds) {
  return visibleIn(db, "SELECT p.owner AS owner, j.value AS album FROM subject_pairs p, json_each(p.settings, '$.albums') j " +
    "WHERE p.kind = 'pets' AND p.owner <> ? AND j.value IN (%IDS%)", [viewer], albumIds);
}
function managedAmong(db, owner, albumIds) {
  return new Set(visibleIn(db, "SELECT DISTINCT j.value AS album FROM subject_pairs p, json_each(p.settings, '$.albums') j " +
    "WHERE p.owner = ? AND j.value IN (%IDS%)", [owner], albumIds).map(x => x.album));
}
// 相册列表的自动分类：只按可见相册 ID 投影出它们被所有者设为宠物还是人物相册。
function kindsAmong(db, owner, albumIds) {
  return new Map(visibleIn(db, "SELECT j.value AS album, p.kind AS kind FROM subject_pairs p, json_each(p.settings, '$.albums') j " +
    "WHERE p.owner = ? AND j.value IN (%IDS%)", [owner], albumIds).map(x => [x.album, x.kind]));
}
function feedback(db, owner, p) {
  return new Map(db.prepare('SELECT asset,choice FROM subject_feedback WHERE owner=? AND pair=?')
    .all(owner, pairKey(p)).map(x => [x.asset, x.choice]));
}

// A co-occurrence never implies a wrong album. A duplicate needs only an unlink.
function plan(matches, albums, present, choices, groupShots = new Set(), meta = null) {
  const results = [];
  for (const [id, targets] of matches) {
    const choice = choices.get(id);
    if (choice === 'keep' || choice === 'neither') continue;
    const info = meta?.get?.(id);
    const date = typeof info?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(info.date) ? info.date : '';
    const score = Number.isFinite(info?.score) ? Number(info.score) : null;
    for (const target of targets) {
      const other = 1 - target;
      const inTarget = present[target].has(id);
      const inOther = present[other].has(id);
      const from = targets.length === 1 && !groupShots.has(id) && inOther ? albums[other] : null;
      if (inTarget && !from) continue;
      results.push({ ticket: randomUUID(), id, to: albums[target], from, inTarget, inOther,
        action: !from ? 'add' : inTarget ? 'unlink' : 'move', date, score });
    }
  }
  return results;
}

const ACTION_ORDER = { add: 0, move: 1, unlink: 2 };

function compareReviewItems(a, b) {
  const aHasScore = Number.isFinite(a?.score);
  const bHasScore = Number.isFinite(b?.score);
  if (aHasScore && bHasScore && a.score !== b.score) return b.score - a.score;
  if (aHasScore !== bHasScore) return aHasScore ? -1 : 1;
  const aDate = typeof a?.date === 'string' ? a.date : '';
  const bDate = typeof b?.date === 'string' ? b.date : '';
  if (aDate !== bDate) {
    if (!aDate) return 1;
    if (!bDate) return -1;
    return bDate.localeCompare(aDate);
  }
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function buildBatches(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const batchSize = clampBatchSize(options.batchSize);
  const deferred = options.deferred instanceof Map ? options.deferred : new Map();
  const albumOrder = Array.isArray(options.albumOrder) ? options.albumOrder : [];
  const batchMap = options.batchMap instanceof Map ? options.batchMap : null;
  const seenTickets = new Set();
  const groups = new Map();
  for (const item of items) {
    if (!item || typeof item.ticket !== 'string' || !item.ticket || seenTickets.has(item.ticket)) continue;
    seenTickets.add(item.ticket);
    const action = item.action || (!item.from ? 'add' : item.inTarget ? 'unlink' : 'move');
    const groupKey = `${action}:${item.from || ''}:${item.to || ''}`;
    let grp = groups.get(groupKey);
    if (!grp) {
      grp = { groupKey, action, from: item.from || null, to: item.to, inTarget: !!item.inTarget, seenIds: new Set(), items: [] };
      groups.set(groupKey, grp);
    }
    if (grp.seenIds.has(item.id)) continue;
    grp.seenIds.add(item.id);
    grp.items.push(item);
  }
  const rankAlbum = id => {
    const idx = albumOrder.indexOf(id);
    return idx >= 0 ? idx : albumOrder.length;
  };
  const sortedGroups = [...groups.values()].sort((a, b) => {
    const toDiff = rankAlbum(a.to) - rankAlbum(b.to) || String(a.to || '').localeCompare(String(b.to || ''));
    if (toDiff !== 0) return toDiff;
    const actDiff = (ACTION_ORDER[a.action] ?? 9) - (ACTION_ORDER[b.action] ?? 9);
    if (actDiff !== 0) return actDiff;
    return String(a.from || '').localeCompare(String(b.from || ''));
  });
  const allBatches = [];
  const pushBatch = (grp, id, chunk) => {
    const dates = chunk.map(x => x.date).filter(Boolean).sort();
    const deferOrder = deferred.has(id) ? deferred.get(id) : null;
    allBatches.push({
      id,
      groupKey: grp.groupKey,
      action: grp.action,
      to: grp.to,
      from: grp.from,
      inTarget: grp.inTarget,
      count: chunk.length,
      startDate: dates[0] || '',
      endDate: dates[dates.length - 1] || '',
      deferred: deferOrder !== null,
      _deferOrder: deferOrder,
      previewIds: chunk.slice(0, 4).map(x => x.id),
      items: chunk,
    });
  };
  for (const grp of sortedGroups) {
    grp.items.sort(compareReviewItems);
    if (batchMap) {
      const assigned = new Map();
      const unassigned = [];
      for (const item of grp.items) {
        const existingId = batchMap.get(item.ticket);
        if (existingId) {
          let bucket = assigned.get(existingId);
          if (!bucket) { bucket = []; assigned.set(existingId, bucket); }
          bucket.push(item);
        } else {
          unassigned.push(item);
        }
      }
      for (const [id, chunk] of assigned) pushBatch(grp, id, chunk);
      for (let offset = 0; offset < unassigned.length; offset += batchSize) {
        const chunk = unassigned.slice(offset, offset + batchSize);
        const id = hash(`${grp.groupKey}:${chunk[0].ticket}`).slice(0, 12);
        for (const it of chunk) batchMap.set(it.ticket, id);
        pushBatch(grp, id, chunk);
      }
    } else {
      for (let offset = 0; offset < grp.items.length; offset += batchSize) {
        const chunk = grp.items.slice(offset, offset + batchSize);
        const id = hash(`${grp.groupKey}:${chunk[0].ticket}`).slice(0, 12);
        pushBatch(grp, id, chunk);
      }
    }
  }
  const active = allBatches.filter(b => !b.deferred);
  const skipped = allBatches.filter(b => b.deferred).sort((a, b) => a._deferOrder - b._deferOrder);
  return [...active, ...skipped].map(({ _deferOrder, ...batch }) => batch);
}

function summarizeBatch(batch) {
  const { items, ...summary } = batch;
  return summary;
}

function eligibleFace(asset, personId) {
  const person = asset.people?.find(p => p.id === personId && !p.isHidden);
  if (!Array.isArray(person?.faces)) return false;
  return person.faces.some(f => {
    const { imageWidth:w, imageHeight:h, boundingBoxX1:x, boundingBoxY1:y, boundingBoxX2:r, boundingBoxY2:b } = f;
    if (![w,h,x,y,r,b].every(Number.isFinite) || w<=0 || h<=0 || x<0 || y<0 || r<=x || b<=y || r>w || b>h) return false;
    const small = (r-x)*(b-y) <= .02*w*h;
    const cx = (x+r)/2, cy = (y+b)/2;
    return !(small && (Math.min(cx,w-cx) <= .15*w || Math.min(cy,h-cy) <= .15*h));
  });
}

// The subprocess never receives an Immich key. It asks for a thumbnail only on a cache miss.
async function runPetWorker(job, records, thumbnail, cache, check, meta, single, priority) {
  if (!petReady()) fail('宠物模型未就绪，请检查本机模型和运行环境。', 503);
  const child = spawn(process.env.PET_PYTHON || 'python3', ['-B', '-u', path.join(petDir,'worker.py'), models, cache], {
    stdio: ['pipe','pipe','ignore'], windowsHide: true,
    env: { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, PYTHONIOENCODING:'utf-8',
      OPENBLAS_NUM_THREADS:'1', OMP_NUM_THREADS:'1', MKL_NUM_THREADS:'1' }
  });
  const closed = new Promise(resolve=>child.once('close',resolve));
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const iter = lines[Symbol.asyncIterator]();
  const exchange = async msg => {
    check();
    const timer = setTimeout(() => child.kill(), 120000);
    try {
      child.stdin.write(JSON.stringify(msg)+'\n');
      const line = await iter.next();
      if (line.done) fail('宠物识别服务未响应，请检查模型环境。',503);
      const response = JSON.parse(line.value);
      if (response.error) fail(response.error === 'training' ? '两本相册都需要更多不同日期的清晰单猫照片。' : '模型处理失败，请检查模型文件。',422);
      return response;
    } finally { clearTimeout(timer); }
  };
  job.stop = () => child.kill();
  try {
    const config = hash(JSON.stringify([job.configFingerprint,job.runtime]));
    const {work,incremental} = await exchange({rows:records,config,single,family:job.kind==='family',full:job.mode==='full'});
    if (!Array.isArray(work) || work.some(i=>!Number.isInteger(i) || !records[i]) || new Set(work).size!==work.length) fail('识别队列异常',502);
    job.mode=incremental?'incremental':'full';
    job.total=work.length;
    const refs=work.filter(i=>records[i].label>=0 || records[i].both);
    const candidates=work.filter(i=>records[i].label<0 && !records[i].both);
    const hits=!incremental && candidates.length>1 ? await priority() : new Set();
    check();
    const first=candidates.filter(i=>hits.has(records[i].id));
    const rest=candidates.filter(i=>!hits.has(records[i].id));
    for (const index of [...refs,...first,...rest]) {
      let reply = await exchange({index});
      if (reply.need) reply = await exchange({bytes:await thumbnail(records[index].id)});
      if (job.verify && job.processed % 50 === 49) await job.verify();
      if (!reply.ok) fail('宠物特征提取未完成',502);
      job.processed++;
      if (rest.length && index===first.at(-1)) {
        let preview;
        try { preview=await exchange({preview:true}); }
        catch (err) { err.retryWithoutPreview=true; throw err; }
        if (job.verify) await job.verify();
        check();
        const ids=new Set(first.map(i=>records[i].id));
        job.previewIds=Array.isArray(preview.matches) ? preview.matches
          .filter(x=>Array.isArray(x) && ids.has(x[0]) && (x[1]===0 || (!single && x[1]===1)))
          .slice(0,4).map(x=>x[0]) : [];
      }
    }
    // 发布结果前再核验一次当前可见范围（家人路径）；变化时任务已被作废并停止。
    if (job.verify) await job.verify();
    // 单目标（家人只共享了一本）只接受第 0 类。
    const { matches } = await exchange(single ? {finish:true,single:true} : {finish:true});
    const known = new Set(records.map(x=>x.id));
    if (!Array.isArray(matches) || matches.some(entry => !Array.isArray(entry) || entry.length < 2 || !known.has(entry[0]) || (entry[1]!==0 && (single || entry[1]!==1)))) fail('模型输出异常',502);
    if (meta) {
      for (const entry of matches) {
        if (entry.length >= 3 && Number.isFinite(entry[2])) {
          const info = meta.get(entry[0]);
          if (info) info.score = Number(entry[2]);
        }
      }
    }
    return new Map(matches.map(([id,i])=>[id,[i]]));
  } finally { delete job.stop; lines.close(); child.stdin.end(); child.kill(); await closed; }
}

function install(app, deps) {
  const { auth, binding, snapshot, verify, db, get, request, albumIds, ownerOf, add, invalidate, uuid, cacheDir } = deps;
  const petLike = kind => kind === 'pets' || kind === 'family';
  const store = reviewStore(path.join(path.dirname(cacheDir),'album-review-cache'));
  const jobs = store.load();
  const locked = new Set();
  const pending = new Map();
  const active = new Set();
  const pendingUserPurges = new Set();
  function userFeatureRoot(userId) {
    return path.join(cacheDir, featureUserDir(userId));
  }
  function jobFeatureDir(job) {
    const albumIds = job.kind === 'family' ? (job.scope?.albums || job.targets || []) : (job.targets || []);
    return path.join(userFeatureRoot(job.userId), featureKey(job.userId, job.owner, job.kind, job.binding, job.source || '', albumIds));
  }
  function removeFeatureDir(job) {
    if (!job || !petLike(job.kind) || !job.binding) return;
    try { fs.rmSync(jobFeatureDir(job), { recursive: true, force: true }); } catch {}
  }
  function removeSharedRefs(job) {
    if (job.kind!=='family') return;
    // 他人的参考特征和共享判定均在此子目录；绝不清除本人的图库向量。
    try { fs.rmSync(path.join(jobFeatureDir(job),'shared-refs'),{recursive:true,force:true}); }
    catch { console.warn('共享参考缓存清理失败'); }
  }
  function removeUserFeatureRoot(userId) {
    if (!userId) return;
    if ([...active].some(j => j.userId === userId)) {
      pendingUserPurges.add(userId);
      return;
    }
    pendingUserPurges.delete(userId);
    try { fs.rmSync(userFeatureRoot(userId), { recursive: true, force: true }); } catch {}
  }
  function pruneUserFeatureDirs(userId, allowedKeys) {
    if (!userId) return;
    const root = userFeatureRoot(userId);
    let entries;
    try {
      if (!fs.existsSync(root)) return;
      entries = fs.readdirSync(root);
    } catch { return; }
    for (const name of entries) {
      if (allowedKeys.has(name)) continue;
      try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch {}
    }
  }
  function discard(job, opts = {}) {
    if (!job || jobs.get(job.key)!==job) return;
    jobs.delete(job.key);
    pending.delete(job.key);
    job.stop?.();
    job.state='revoked';job.items=[];
    store.remove(job.key);
    if (opts.purgeFeatures) {
      if (active.has(job)) job.purgeFeaturesOnExit = true;
      else removeFeatureDir(job);
    } else if (opts.purgeSharedRefs && job.kind==='family') {
      if (active.has(job)) job.purgeSharedRefsOnExit=true;
      else removeSharedRefs(job);
    }
  }
  function purgeUser(userId) {
    if (!userId) return;
    for (const j of [...jobs.values()]) {
      if (j.userId === userId) discard(j, { purgeFeatures: true });
    }
    // 即使旧任务早已过期或停止，解绑/换绑时仍直接回收该用户在持久卷下的全部特征目录。
    removeUserFeatureRoot(userId);
  }
  const valid = id => typeof id === 'string' && uuid.test(id);
  const cleanup = setInterval(() => {
    for (const j of [...jobs.values()]) if (expired(j) && !locked.has(j.owner)) {
      // 票据过期不等于撤权。特征与基线由绑定、可编辑范围和配置单独管理。
      try { discard(j); } catch { console.warn('相册扫描缓存清理失败'); }
    }
  }, 60000);
  cleanup.unref();
  function context(user,row) {
    const snap = snapshot(user,row);
    if (!snap?.immichUserId) fail('未绑定 Immich',412);
    const owner = snap.immichUserId;
    const check = () => { if (!verify(user,snap).ok) fail('云相册账号已变化，请重新进入。'); };
    const read = async url => { check(); const result=await get(url,row.api_key); check(); return result; };
    const send = async (url, opts) => { check();const r=await request(url,row.api_key,opts);check();return r; };
    return {user,owner,row,check,read,send,snap};
  }
  function lane(ctx,kind,source) {
    return {...ctx,kind,key:jobKey(ctx.user.id,ctx.owner,kind,source)};
  }
  function route(method, suffix, action) {
    app[method](ROOT + suffix, async (req,res) => {
      res.set('Cache-Control','private, no-store');
      try {
        const user = auth(req);
        if (!user) fail('请先登录',401);
        const ctx = context(user,binding(user));
        const kind = req.params.kind;
        if (kind && !['pets','people','family'].includes(kind)) fail('无效的分类',400);
        let source = kind==='family' ? req.body?.source || req.query.source : undefined;
        if (source && typeof source!=='string') fail('无效的共享来源',400);
        // 旧版单通道客户端没有传 source；按实时可编辑共享来源与本人任务并集判定唯一性，多来源拒绝猜测。
        if (kind==='family' && !source) {
          const own = [...jobs.values()].filter(j=>j.userId===user.id && j.owner===ctx.owner && j.kind===kind);
          const liveList = await ctx.read('/api/albums?shared=true');
          const liveEditable = familyPairs(ctx, liveList).filter(p=>p.albums.some(a=>a.canAdd)).map(p=>p.source);
          const candidates = new Set([...liveEditable, ...own.map(j=>j.source).filter(Boolean)]);
          if (candidates.size > 1) fail('存在多个共享来源，请明确指定来源。', 409);
          source = [...candidates][0];
        }
        const result = await action({...lane(ctx,kind,source),req});
        ctx.check(); res.json(result);
      } catch(e) {
        res.status(e.reviewStatus || 502).json({message:e.reviewStatus ? e.message : '未能核实云相册数据，请重试。'});
      }
    });
  }
  const current = ctx => ctx.kind==='family' ? null : pairs(db(),ctx.owner).find(p=>p.kind===ctx.kind);
  // 宠物参考与共享范围由 livePetJob 另行核验。
  function jobFor(ctx) {
    const j = jobs.get(ctx.key);
    if (!j || j.userId!==ctx.user.id || j.owner!==ctx.owner) return null;
    ctx.check();
    if ((petLike(j.kind) && j.runtime!==petRuntime()) || expired(j) || j.binding!==bindingId(ctx.snap) || (j.snap && !verify(ctx.user,j.snap).ok) ||
        (ctx.kind!=='family' && j.rev!==current(ctx)?.rev)) {
      discard(j, { purgeFeatures: j.binding!==bindingId(ctx.snap) }); return null;
    }
    // 进程代次不跨重启持久化。先核对稳定的绑定指纹，再使用本次会话的核验快照。
    if (!j.snap) {
      j.snap=ctx.snap;
      const choices=feedback(db(),ctx.owner,j.scope || current(ctx));
      j.items=j.items.filter(x=>!['keep','neither',x.to].includes(choices.get(x.id)));
    }
    return j;
  }
  // 本人共享列表中他人拥有、本人是成员的相册；未共享给本人的相册 Immich 不会返回。
  function sharedList(ctx,list) {
    if (!Array.isArray(list)) fail('无法读取共享相册',502);
    return list.filter(a=>valid(a?.id) && ownerOf(a) && ownerOf(a)!==ctx.owner).map(a=>{
      const me = (a.albumUsers||[]).find(u=>u?.user?.id===ctx.owner && String(u.role||'').toLowerCase()!=='owner');
      return {id:a.id, name:a.albumName || '未命名相册', ownerId:ownerOf(a), isMember:!!me,
        canAdd:String(me?.role||'').toLowerCase()==='editor', shared:true, count:a.assetCount, updatedAt:a.updatedAt};
    }).filter(a=>a.isMember);
  }
  // 按单本开放：每位所有者的宠物相册中共享给本人的那一本或两本；rev 与指纹只由本人可见范围与角色决定，不泄露私有配置变化。
  function familyPairs(ctx,list) {
    const visible = sharedList(ctx,list);
    const rows = petAlbumsAmong(db(), ctx.owner, visible.map(a=>a.id));
    return familyShare.visibleSharedPetPairs(rows, visible, ctx.owner).map(p=>{
      const albums=p.albums.map(({id,name,canAdd,count,updatedAt})=>({id,name,canAdd,count,updatedAt,shared:true}));
      const configFingerprint=hash(JSON.stringify([p.rev,albums.map(a=>[a.id,a.name,a.canAdd])]));
      return {source:p.owner,rev:p.rev,albums,configFingerprint};
    });
  }
  async function ensureFamily(ctx,scope) {
    const list=await ctx.read('/api/albums?shared=true');
    const found=familyPairs(ctx,list).find(p=>p.source===scope?.source && p.rev===scope?.rev);
    if (!found || (scope.configFingerprint && found.configFingerprint!==scope.configFingerprint)) fail('家人已调整宠物相册共享，请重新进入。',403);
    const selected=found.albums.filter(a=>a.canAdd);
    if (!selected.length) fail('需要相册所有者开启编辑权限后才能加入。',403);
    return {...found,albums:selected};
  }
  // 写后不能只核对数量：同时发生的一进一出会让旧票据被错误续签。
  async function exactMembersAfterWrite(ctx,job,live,{album,ids,remove}) {
    const slot=job.targets.indexOf(album);
    if (slot<0 || !job.referenceMembers || !ids.length) return null;
    const expected=new Set(job.referenceMembers[slot]);
    for (const id of ids) {
      const key=hash(id);
      if (expected.has(key)!==remove) return null;
      if (remove) expected.delete(key); else expected.add(key);
    }
    if (!live.every((a,i)=>{
      const before=job.albums[i];
      if (i!==slot) return referenceVersion([a])===referenceVersion([before]);
      return a.shared===before.shared && a.name===before.name && a.count===expected.size;
    })) return null;
    const index=await albumIds(album,ctx.row.api_key);
    if (!index.complete || index.ids.size!==expected.size || [...index.ids].some(id=>!expected.has(hash(id)))) return null;
    // 列举期间换版也不续签。
    const after=await selectedFor(ctx,job,current(ctx));
    if (referenceVersion(after)!==referenceVersion(live)) return null;
    return job.referenceMembers.map((members,i)=>i===slot ? [...expected] : members);
  }
  // 先核权、再比对生成票据时的版本，不能先用实时列表覆盖旧参考。
  // change 只由持锁的确认路径传入：允许本次写入的目标按回执增减，其余相册必须不变。
  async function livePetJob(ctx,job,{writing=false,change}={}) {
    if (!job || !petLike(ctx.kind)) return job;
    const busy=()=>!writing && job.state==='ready' && locked.has(ctx.owner);
    if (busy()) fail('有操作正在处理，请稍后再试。');
    const expected=job.referenceVersion;
    try {
      const live=await selectedFor(ctx,job,current(ctx));
      if (jobFor(ctx)!==job || busy() || (expected && expected!==job.referenceVersion)) fail('建议已更新，请刷新。');
      if (live.length!==job.targets.length || live.some((a,i)=>a.id!==job.targets[i])) fail('参考相册已不可用，请重新设置。',403);
      if (job.state==='ready' || job.referenceVersion) {
        const members=change ? await exactMembersAfterWrite(ctx,job,live,change) : job.referenceMembers;
        if (change && jobFor(ctx)!==job) fail('本次扫描已过期。');
        if ((job.state==='ready' && !members) || (!change && referenceVersion(live)!==job.referenceVersion)) {
          discard(job,{purgeSharedRefs:true});
          if (change) return null; // 已确认的操作保留回执；剩余票据和快照立即作废。
          throw Object.assign(new Error('参考相册已变化，请重新扫描。'), {reviewStatus:409, referenceChanged:true});
        }
        if (change) {
          job.referenceMembers=members;
          job.referenceVersion=referenceVersion(live);
          job.needsRecompare=true;
        }
      }
      job.albums=live;
      return job;
    } catch (e) {
      if (e.reviewStatus===403) discard(job, { purgeFeatures: true });
      else if (change && (!e.reviewStatus || e.reviewStatus===502) && jobFor(ctx)===job) {
        // 远端操作已确认，但读不到完整的写后现场：只返回回执，不续签。
        discard(job,{purgeSharedRefs:true});
        return null;
      }
      throw e;
    }
  }
  const checkReferences=(ctx,job)=>livePetJob(ctx,job,{writing:true});
  const afterWrite=(ctx,job,album,ids,remove=false)=>livePetJob(ctx,job,{
    writing:true,change:{album,ids,remove},
  });
  async function albums(ctx) {
    const list = await ctx.read('/api/albums');
    if (!Array.isArray(list)) fail('无法读取相册列表',502);
    return list.filter(a=>valid(a?.id) && ownerOf(a)===ctx.owner)
      .map(a=>({id:a.id, name:a.albumName || '未命名相册', shared:!!a.shared || (a.albumUsers?.length||0)>1, count:a.assetCount, updatedAt:a.updatedAt}));
  }
  async function ensurePair(ctx,pair) {
    const list = await albums(ctx);
    const selected = pair.albums.map(id=>list.find(a=>a.id===id));
    if (selected.some(a=>!a)) fail('相册已移除或当前账号不是所有者，请重新设置。',403);
    return selected;
  }
  route('get','',async ctx=>{
    const [own,list]=await Promise.all([albums(ctx),ctx.read('/api/albums?shared=true')]);
    const shared=familyPairs(ctx,list), configured=pairs(db(),ctx.owner);
    if (ctx.req.query.auto==='1' || ctx.req.query.force==='1') autoScan(ctx,configured,shared,ctx.req.query.force==='1',own);
    return {albums:own.map(projectAlbum),pairs:configured,petReady:petReady(),binding:bindingId(ctx.snap),shared:shared.map(({source,rev,albums})=>({source,rev,albums:albums.map(projectAlbum)}))};
  });
  route('put','/:kind',async ctx=>{
    const body=ctx.req.body || {};
    if (ctx.kind==='family') fail('共享宠物相册由所有者设置。',400);
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const distinct = ids => Array.isArray(ids) && ids.length===2 && ids.every(valid) && ids[0]!==ids[1];
    if (!body.disable) {
      if (ctx.kind==='pets' && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
      if (!distinct(body.albums) || (ctx.kind==='people' && !distinct(body.people))) fail('请分别选择两个不同的相册和对应身份。',400);
      await ensurePair(ctx,body);
      if (ctx.kind==='people') {
        const raw=await ctx.read('/api/people?size=150&withHidden=false');
        const visible=Array.isArray(raw)?raw:raw?.people;
        if (!Array.isArray(visible) || !body.people.every(id=>visible.some(p=>p.id===id && !p.isHidden && p.name?.trim()))) fail('请选择已命名且可见的人物。',400);
      }
    }
    ctx.check();
    if (locked.has(ctx.owner) || (body.rev || null)!==(current(ctx)?.rev || null)) fail('设置已变化，请重新进入。');
    if (body.disable===true) {
      db().prepare('DELETE FROM subject_pairs WHERE owner=? AND kind=?').run(ctx.owner,ctx.kind);
    } else {
      if (body.disable || pairs(db(),ctx.owner).some(p=>p.kind!==ctx.kind && p.albums.some(id=>body.albums.includes(id)))) fail('相册不能同时用于人物和宠物。');
      const order = body.albums[0] < body.albums[1] ? [0,1] : [1,0];
      const config={albums:order.map(i=>body.albums[i]),people:ctx.kind==='people'?order.map(i=>body.people[i]):[]};
      db().prepare('INSERT OR REPLACE INTO subject_pairs (owner,kind,rev,settings) VALUES (?,?,?,?)')
        .run(ctx.owner,ctx.kind,randomUUID(),JSON.stringify(config));
    }
    discard(jobs.get(ctx.key), { purgeFeatures: body.disable === true });invalidate(ctx.user.id,ctx.owner);
    return {ok:true,pair:current(ctx)||null};
  });

  function isPhoto(asset,ctx) {
    return valid(asset?.id) && asset.ownerId===ctx.owner && asset.type==='IMAGE' && !asset.isTrashed &&
      (!asset.visibility || ['timeline','archive'].includes(asset.visibility));
  }
  async function search(ctx, payload, check) {
    const rows=new Map();
    for (let page=1;page<=101;page++) {
      check();
      const r=await ctx.send('/api/search/metadata',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({page,size:500,isTrashed:false,type:'IMAGE',order:'desc',...payload}),timeoutMs:30000});
      const a=r.ok && (await r.json()).assets;
      if (!Array.isArray(a?.items)) fail('照片检索失败，请重新扫描。',502);
      for (const asset of a.items) {
        if (!valid(asset?.id)) fail('照片列表不完整。',502);
        if (isPhoto(asset,ctx)) rows.set(asset.id,{id:asset.id,date:String(asset.fileCreatedAt||asset.localDateTime||'').slice(0,10),stamp:asset.updatedAt||asset.checksum||''});
      }
      if (rows.size>maxPhotos) break;
      if (a.nextPage==null && (a.nextPage===null || a.items.length<500)) return rows;
      if (a.nextPage==='' || a.nextPage===false) return rows;
      if (a.nextPage!==undefined && Number(a.nextPage)!==page+1) fail('照片分页异常，请重试。',502);
    }
    fail('本次索引超出扫描上限，未生成不完整建议。',422);
  }
  // 仅作优先级提示，不翻页、不扩大候选集。服务端截断、无索引或超时都不影响完整扫描。
  async function clipPriority(ctx,images,choices) {
    try {
      const r=await ctx.send('/api/search/smart',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({query:'a photo of a pet cat',page:1,size:48}),timeoutMs:1500});
      if (!r.ok) { await r.body?.cancel(); return new Set(); }
      const items=(await r.json())?.assets?.items;
      if (Array.isArray(items)) return new Set(items.slice(0,48)
        .filter(a=>isPhoto(a,ctx) && images.has(a.id) && !choices.has(a.id)).map(a=>a.id));
    } catch { /* 可选的排序通道；调用方在继续前重新核验绑定。 */ }
    return new Set();
  }
  async function scan(ctx,pair,job) {
    const family = ctx.kind==='family';
    if (petLike(ctx.kind) && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
    const check=()=>{
      ctx.check();
      if (jobs.get(ctx.key)!==job || (!family && current(ctx)?.rev!==job.rev)) fail('配置已变更，请重新扫描。');
    };
    // 家人路径：目标只含本人可见的相册；只共享了一本时单目标识别，另一本完全不参与。
    const selected=family ? (await ensureFamily(ctx,job.scope)).albums : await ensurePair(ctx,pair);
    if (petLike(ctx.kind)) job.referenceVersion=referenceVersion(selected);
    const targets=family ? selected.map(a=>a.id) : pair.albums;
    const single=family && targets.length===1;
    const present=[], rows=new Map();
    for (const a of selected) {
      check();const index=await albumIds(a.id,ctx.row.api_key,family ? {rows:true} : undefined);
      if (!index.complete || !Number.isInteger(a.count) || index.ids.size!==a.count) fail('相册索引不完整，未生成建议。请刷新重试。',502);
      present.push(index.ids);
      for (const [id,row] of index.rows || []) rows.set(id,row);
    }
    // 快照仅保存已授权参考册的成员摘要，不记录整个图库或参考图明文 ID。
    if (petLike(ctx.kind)) job.referenceMembers=present.map(ids=>Array.from(ids,hash));
    if (single) present.push(new Set());
    const choices=feedback(db(),ctx.owner,family ? job.scope : pair);
    let matches;
    const groupShots = new Set();
    const itemMeta = new Map();
    let own = null;
    if (petLike(ctx.kind)) {
      const images=await search(ctx,{visibility:'timeline'},check);
      for (const [id,item] of await search(ctx,{visibility:'archive'},check)) images.set(id,item);
      if (images.size>maxPhotos) fail('照片数量超出本次扫描上限。',422);
      const records=[];
      // 完整枚举后再核权，worker 只能按本次可见清单回收失效特征。
      await livePetJob(ctx,job);
      if (family) {
        // 参考样本只来自共享给本人的相册（经本人密钥读取）；候选只来自本人自己的照片。
        own = new Set(images.keys());
        for (const id of new Set([...present[0],...present[1]])) {
          const row=rows.get(id);
          if (own.has(id) || !row || row.isImage===false) continue;
          const bits=present.map(s=>s.has(id));
          records.push({id,date:row.day,stamp:row.thumbhash,sharedRef:row.ownerId!==ctx.owner,label:bits[0]===bits[1]?-1:bits.indexOf(true),both:bits[0]&&bits[1],confirmed:false});
        }
      }
      for (const [id,item] of images) {
        itemMeta.set(id, { date: item.date || '' });
        const bits=present.map(s=>s.has(id)),choice=choices.get(id);
        const label=choice==='neither'?2:targets.includes(choice)?targets.indexOf(choice):bits[0]===bits[1]?-1:bits.indexOf(true);
        records.push({...item,label,both:bits[0] && bits[1],confirmed:!!choice && targets.includes(choice)});
      }
      const thumbnail=async id=>{
        check();const r=await ctx.send(`/api/assets/${id}/thumbnail?size=thumbnail`,{timeoutMs:16000});
        if (!r.ok || !r.headers.get('content-type')?.startsWith('image/')) fail('缩略图读取失败，请重试。',502);
        const chunks=[];let bytes=0;
        for await (const chunk of r.body) {
          bytes+=chunk.length;if (bytes>5*1024*1024) fail('缩略图过大。',502);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks).toString('base64');
      };
      if (family) job.verify=()=>livePetJob(ctx,job);
      const run=priority=>runPetWorker(job,records,thumbnail,jobFeatureDir(job),check,itemMeta,single,priority);
      try { matches=await run(()=>clipPriority(ctx,images,choices)); }
      catch (err) {
        if (!err.retryWithoutPreview) throw err;
        // 可选预览导致子进程退出：重新核权，复用已完成的特征，仅重试一次普通遍历。
        check();
        if (job.verify) await job.verify();
        job.processed=0;
        matches=await run(()=>new Set());
      }
      await livePetJob(ctx,job);
    } else {
      const found=[];
      for (const person of pair.people) found.push(await search(ctx,{personIds:[person]},check));
      const ids=new Set([...found[0].keys(),...found[1].keys()]);
      job.total=ids.size;matches=new Map();
      for (const id of ids) {
        check();const asset=await ctx.read(`/api/assets/${id}`);job.processed++;
        if (asset?.id!==id || !isPhoto(asset,ctx)) continue;
        const metaRow = found[0].get(id) || found[1].get(id);
        itemMeta.set(id, { date: metaRow?.date || String(asset.fileCreatedAt || asset.localDateTime || '').slice(0, 10) });
        if (!Array.isArray(asset.people) || !asset.people.some(p=>p.faces?.length)) { job.skipped++;continue; }
        const targets=[0,1].filter(i=>found[i].has(id) && eligibleFace(asset,pair.people[i]));
        // A second detection or group membership vetoes removal, even if it was edge-filtered.
        if (asset.people.length>1 || asset.people[0].faces.length>1 || (found[0].has(id) && found[1].has(id))) groupShots.add(id);
        if (targets.length) matches.set(id,targets);
      }
    }
    check();
    let items=plan(matches,single ? [targets[0],null] : targets,present,choices,groupShots,itemMeta);
    if (family) {
      // 已在模型返回后核权；成员只能建议将自己的照片加入可编辑的共享相册。
      const addable=new Set(selected.filter(a=>a.canAdd).map(a=>a.id));
      items=items.filter(x=>own.has(x.id) && !x.from && !x.inTarget && !x.inOther && addable.has(x.to) && !choices.has(x.id));
    }
    job.items=items;job.targets=targets;
    job.albums=selected;job.scannedAt=job.touched=Date.now();
    store.save(job);
    job.state='ready';
  }
  // 在任何异步 I/O 前占位；手动、自动及重试共用同一个上限：全局两路，宠物一路。
  function capacity(kind) {
    return active.size<2 && (!petLike(kind) || ![...active].some(j=>petLike(j.kind)));
  }
  function drain() {
    for (const [key,{ctx,pair,job}] of pending) {
      if (!capacity(job.kind)) continue;
      pending.delete(key);
      active.add(job);
      setImmediate(async()=>{
        try {
          if (jobs.get(key)!==job) return;
          ctx.check();
          await scan(ctx,pair,job);
        } catch(e) {
          if (jobs.get(key)===job) {
            job.state='error';job.items=[];
            job.message=e.reviewStatus?e.message:'扫描未完成，请检查云相册及模型服务。';
          }
        } finally {
          delete job.verify;
          active.delete(job);
          if (job.purgeFeaturesOnExit) {
            delete job.purgeFeaturesOnExit;
            removeFeatureDir(job);
          } else if (job.purgeSharedRefsOnExit) removeSharedRefs(job);
          if (pendingUserPurges.has(job.userId)) removeUserFeatureRoot(job.userId);
          drain();
        }
      });
    }
  }
  function schedule(ctx,pair,force,{manual=false,mode='incremental',selected}={}) {
    const old=jobFor(ctx);
    const configFingerprint=pair.configFingerprint || hash(JSON.stringify([pair.kind,pair.rev,pair.albums,pair.people]));
    if (old?.configFingerprint===configFingerprint) {
      if (old.state==='scanning') {
        if (mode==='full' && old.mode!=='full') fail('已有扫描正在运行，请稍后再试。',429);
        return;
      }
      // 短时间反复打开探索沿用票据；刷新跳过节流，但不强制全库比对。
      const fresh=!petLike(ctx.kind) || (!old.needsRecompare && Date.now()-old.scannedAt<300000 &&
        selected && old.referenceVersion===referenceVersion(selected));
      if (!force && old.state==='ready' && fresh) return;
    }
    if (manual && !capacity(ctx.kind)) fail('已有扫描正在运行，请稍后再试。',429);
    discard(old,{purgeSharedRefs:selected && old?.referenceVersion!==referenceVersion(selected)});
    const {key,kind,user,owner,snap}=ctx;
    const targets = kind === 'family' ? pair.albums.filter(a=>a.canAdd).map(a=>a.id) : (Array.isArray(pair.albums) ? [...pair.albums] : []);
    const job={key,id:randomUUID(),kind,userId:user.id,owner,snap,binding:bindingId(snap),rev:pair.rev,configFingerprint,
      targets,touched:Date.now(),state:'scanning',processed:0,total:0,skipped:0,items:[],...transient()};
    if (petLike(kind)) { job.mode=mode; job.runtime=petRuntime(); }
    if (kind==='family') {
      job.source=pair.source;
      job.scope={source:pair.source,rev:pair.rev,configFingerprint,albums:targets};
    }
    jobs.set(key,job);
    const {req,...background}=ctx;
    pending.set(key,{ctx:background,pair,job});
    drain();
  }
  function autoScan(ctx,configured,shared,force,own) {
    ctx.check();
    if (locked.has(ctx.owner)) return;
    const currentBinding=bindingId(ctx.snap);
    const editable=shared.filter(p=>p.albums.some(a=>a.canAdd));
    for (const job of [...jobs.values()]) {
      if (job.userId!==ctx.user.id) continue;
      if (job.owner!==ctx.owner || job.binding!==currentBinding) {
        discard(job, { purgeFeatures: true });
        continue;
      }
      if (job.kind==='family' && !editable.some(p=>p.source===job.source && p.configFingerprint===job.configFingerprint)) {
        discard(job, { purgeFeatures: true });
      }
    }
    const petsPair = configured.find(p => p.kind === 'pets');
    const allowedFeatureDirs = new Set([
      ...(petsPair ? [featureKey(ctx.user.id, ctx.owner, 'pets', currentBinding, '', petsPair.albums)] : []),
      ...editable.map(p => featureKey(ctx.user.id, ctx.owner, 'family', currentBinding, p.source, p.albums.filter(a => a.canAdd).map(a => a.id))),
      ...[...active].filter(j => j.userId === ctx.user.id && j.binding).map(j => featureKey(j.userId, j.owner, j.kind, j.binding, j.source || '', j.kind === 'family' ? (j.scope?.albums || j.targets || []) : (j.targets || []))),
    ]);
    pruneUserFeatureDirs(ctx.user.id, allowedFeatureDirs);
    for (const p of editable) schedule(lane(ctx,'family',p.source),p,force,{selected:p.albums.filter(a=>a.canAdd)});
    for (const p of configured) schedule(lane(ctx,p.kind),p,force,{selected:own && p.albums.map(id=>own.find(a=>a.id===id))});
  }
  route('post','/:kind/scan',async ctx=>{
    const body=ctx.req.body||{};
    if (petLike(ctx.kind) && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
    let pair=current(ctx);
    if (ctx.kind==='family') {
      try {
        pair=await ensureFamily(ctx,{source:body.source,rev:body.rev});
      } catch (e) {
        if (e.reviewStatus===403) await livePetJob(ctx,jobFor(ctx)).catch(()=>{});
        throw e;
      }
    } else if (!pair || pair.rev!==body.rev) fail('请先设置要整理的相册。');
    if (locked.has(ctx.owner)) fail('请等待本次操作完成。');
    if (body.mode!==undefined && !['incremental','full'].includes(body.mode)) fail('无效的扫描模式',400);
    schedule(ctx,pair,true,{manual:true,mode:body.mode});
    return {ok:true};
  });
  function viewItemsFor(job, view) {
    const selected = view === 'fix' ? 'fix' : 'add';
    const additions = job.items.filter(x => !x.from);
    const fixes = job.items.filter(x => x.from);
    return { selected, additions, fixes, list: selected === 'fix' ? fixes : additions };
  }
  function batchMapFor(job, view, batchSize) {
    const key = `${view}:${batchSize}`;
    let map = job.batchMaps.get(key);
    if (!map) {
      map = new Map();
      job.batchMaps.set(key, map);
    }
    return map;
  }
  function deferredFor(job, view, batchSize) {
    const key = `${view}:${batchSize}`;
    let map = job.deferred.get(key);
    if (!map) {
      map = new Map();
      job.deferred.set(key, map);
    }
    return map;
  }
  function pruneDeferred(deferredMap, batches) {
    if (!deferredMap) return;
    const live = new Set(batches.map(b => b.id));
    for (const id of [...deferredMap.keys()]) if (!live.has(id)) deferredMap.delete(id);
  }
  function recordCompletedRequest(job, reqKey, payload) {
    if (!reqKey) return;
    job.completedRequests.set(reqKey, payload);
    if (job.completedRequests.size > MAX_COMPLETED_REQUESTS) {
      const oldest = job.completedRequests.keys().next().value;
      if (oldest !== undefined) job.completedRequests.delete(oldest);
    }
  }
  route('get','/:kind/status',async ctx=>{
    const job=await livePetJob(ctx,jobFor(ctx));
    if (!job) return {state:'idle'};
    job.touched=Date.now();
    const {state,processed,total,skipped,message}=job;
    const {selected,additions,fixes,list}=viewItemsFor(job,ctx.req.query.view);
    const batchSize=clampBatchSize(ctx.req.query.batchSize);
    const offset=Math.max(0,Math.min(Number.parseInt(ctx.req.query.offset,10)||0,Math.floor(Math.max(0,list.length-1)/LEGACY_PAGE)*LEGACY_PAGE));
    const albumOrder=(job.albums||[]).map(a=>a.id);
    const deferredMap=deferredFor(job,selected,batchSize);
    const batches=state==='ready'?buildBatches(list,{batchSize,deferred:deferredMap,albumOrder,batchMap:batchMapFor(job,selected,batchSize)}):[];
    pruneDeferred(deferredMap,batches);
    const requestedBatch=typeof ctx.req.query.batch==='string'?ctx.req.query.batch.trim():'';
    const requestedIdx=requestedBatch?batches.findIndex(b=>b.id===requestedBatch):-1;
    const batchIndex=requestedIdx>=0?requestedIdx:0;
    const activeBatch=batches[batchIndex]||null;
    return {
      state,jobId:job.id,processed,total,skipped,message,scannedAt:job.scannedAt,queued:pending.has(job.key),
      mode:job.mode,previewIds:state==='scanning' ? job.previewIds : undefined,
      counts:{add:additions.length,fix:fixes.length},
      offset,batchSize,batchIndex,
      totalBatches:batches.length,
      remainingBatches:Math.max(0,batches.length-1),
      remainingItems:list.length,
      otherBatchItems:Math.max(0,list.length-(activeBatch?activeBatch.count:0)),
      albums:job.albums?.map(projectAlbum),
      ...(job.source ? {source:job.source,rev:job.rev} : {}),
      batches:batches.map(summarizeBatch),
      activeBatch,
      items:list.slice(offset,offset+LEGACY_PAGE),
      more:offset+LEGACY_PAGE<list.length
    };
  });
  route('post','/:kind/stop',ctx=>{
    const job=jobFor(ctx);
    const wantedId=typeof ctx.req.body?.jobId==='string' && ctx.req.body.jobId ? ctx.req.body.jobId : '';
    if (job?.state==='scanning' && (!wantedId || job.id===wantedId)) discard(job);
    return {ok:true};
  });
  route('post','/:kind/batch-skip',async ctx=>{
    const job=await livePetJob(ctx,jobFor(ctx));
    if (!job || job.state!=='ready' || locked.has(ctx.owner)) fail('当前批次已变化，请刷新。');
    const body=ctx.req.body||{};
    const {selected,list}=viewItemsFor(job,body.view);
    const batchSize=clampBatchSize(body.batchSize);
    const batchId=typeof body.batchId==='string'?body.batchId.trim():'';
    if (!batchId) fail('缺少批次标识。',400);
    const albumOrder=(job.albums||[]).map(a=>a.id);
    const bMap=batchMapFor(job,selected,batchSize);
    const deferredMap=deferredFor(job,selected,batchSize);
    const batches=buildBatches(list,{batchSize,deferred:deferredMap,albumOrder,batchMap:bMap});
    if (!batches.some(b=>b.id===batchId)) fail('当前批次已变化，请刷新。');
    job.touched=Date.now();
    if (batches.length<=1) return {ok:true,nextBatchId:batchId,totalBatches:batches.length,cycled:false};
    deferredMap.set(batchId,++job.deferSeq);
    let cycled=false;
    if (batches.every(b=>deferredMap.has(b.id))) {
      cycled=true;
      deferredMap.clear();
      deferredMap.set(batchId,++job.deferSeq);
    }
    const nextBatches=buildBatches(list,{batchSize,deferred:deferredMap,albumOrder,batchMap:bMap});
    pruneDeferred(deferredMap,nextBatches);
    return {ok:true,nextBatchId:nextBatches[0]?.id||null,totalBatches:nextBatches.length,cycled};
  });

  function applyFeedbackAndRemove(ctx, job, pair, item, action) {
    const choice = action === item.action ? item.to : action;
    db().prepare('INSERT OR REPLACE INTO subject_feedback(owner,pair,asset,choice) VALUES(?,?,?,?)')
      .run(ctx.owner, pairKey(job.scope || pair), item.id, choice);
    if (choice==='neither') job.needsRecompare=true;
    job.items = job.items.filter(x => x.ticket !== item.ticket && (action === item.action || x.id !== item.id));
    for (const pending of job.items) if (pending.id === item.id && pending.to !== item.to) pending.inOther = true;
  }

  // 家人路径的相册核验：只核对本人可见的那几本，目标必须可编辑，只允许加入。
  async function selectedFor(ctx,job,pair) {
    return ctx.kind==='family' ? (await ensureFamily(ctx,job.scope)).albums : ensurePair(ctx,pair);
  }
  async function decisionAlbums(ctx,job,pair) {
    // 宠物在取得票据时已实时核验，写入前再核验；人物仍沿用原来的相册元数据检查。
    if (petLike(ctx.kind)) return job.albums;
    const selected=await ensurePair(ctx,pair);
    if (selected.length!==job.albums.length || selected.some((a,i)=>a.id!==job.albums[i].id || a.name!==job.albums[i].name || a.shared!==job.albums[i].shared)) fail('相册名称或共享状态已改变，请重新扫描。');
    return selected;
  }
  function familyAddOnly(ctx,selected,item,isApply) {
    if (ctx.kind!=='family' || !isApply) return;
    if (item.action!=='add' || item.from) fail('共享相册只支持加入自己的照片。',400);
    if (!selected.find(a=>a.id===item.to)?.canAdd) fail('需要相册所有者开启编辑权限后才能加入。',403);
  }

  route('post','/:kind/batch-decide',async ctx=>{
    const body=ctx.req.body||{};
    const job=await livePetJob(ctx,jobFor(ctx)), pair=ctx.kind==='family' ? job?.scope : current(ctx);
    if (!job || job.state!=='ready' || !pair) fail('本批建议已变化，请刷新。');
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const reqKey=typeof body.requestId==='string' && body.requestId.trim() ? body.requestId.trim().slice(0,128) : '';
    if (reqKey && job.completedRequests.has(reqKey)) {
      return {...job.completedRequests.get(reqKey), idempotent:true};
    }
    const rawDecisions=body.decisions;
    if (!Array.isArray(rawDecisions) || rawDecisions.length===0 || rawDecisions.length>MAX_BATCH_SIZE) {
      fail(`单批最多处理 ${MAX_BATCH_SIZE} 张照片。`,400);
    }
    const seenTickets=new Set();
    const seenAssets=new Set();
    const entries=[];
    for (const d of rawDecisions) {
      const ticket=typeof d?.ticket==='string'?d.ticket.trim():'';
      const action=typeof d?.action==='string'?d.action.trim():'';
      if (!ticket || !action || seenTickets.has(ticket)) fail('批次提交参数无效或包含重复条目。',400);
      seenTickets.add(ticket);
      const item=job.items.find(x=>x.ticket===ticket);
      if (!item) fail('本批建议已变化，请刷新。');
      if (seenAssets.has(item.id)) fail('同一张照片不能在单批内重复提交。',400);
      seenAssets.add(item.id);
      if (![item.action,'keep',...(petLike(ctx.kind)?['neither']:[])].includes(action)) fail('请确认具体操作。',400);
      entries.push({item,action});
    }
    locked.add(ctx.owner);
    let wrote=false;
    let ambiguousWrite=false;
    const before=job.items;
    const failed=[];
    let applied=0, kept=0, neither=0;
    const completed=new Set();
    const stoppedReceipt=(addedOnly=null)=>{
      const message='参考相册已变化，请重新扫描。';
      const remaining=entries.filter(({item})=>!completed.has(item.ticket)).map(({item})=>({
        ticket:item.ticket,id:item.id,message:item===addedOnly?'已加入目标相册，未移出原相册。':message,
      }));
      return {ok:true,rescanRequired:true,message,applied,kept,neither,partial:remaining.length>0,
        failed:remaining,retryBatchId:null,counts:{add:0,fix:0}};
    };
    const markWriting = () => {
      // 首次远端写入前必须确认旧磁盘快照已删除（fail-closed），避免远端成功与本地反馈提交之间崩溃后重启恢复旧建议。
      if (!wrote) store.removeStrict(job.key);
      wrote = true;
    };
    const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
    const contains=async assetId=>{
      const list=await ctx.read(`/api/albums?assetId=${assetId}`);
      if (!Array.isArray(list) || list.some(a=>!valid(a?.id))) fail('无法确认照片归属。',502);
      return new Set(list.map(a=>a.id));
    };
    const targets=job.targets || pair.albums;
    let liveAlbums=null;
    const validatePair=async()=>{
      liveAlbums=await decisionAlbums(ctx,job,pair);
      check();
    };
    const validateAsset=async(item,isApply)=>{
      familyAddOnly(ctx,liveAlbums,item,isApply);
      const asset=await ctx.read(`/api/assets/${item.id}`);
      if (asset?.id!==item.id || !isPhoto(asset,ctx)) fail('照片不可用，请重新扫描。');
      if (ctx.kind==='people' && isApply && (!eligibleFace(asset,pair.people[pair.albums.indexOf(item.to)]) ||
          (item.from && (asset.people.length!==1 || asset.people[0].faces.length!==1)))) fail('人物分组已变化，请重新扫描。');
      check();
    };
    try {
      await validatePair();
      const addGroups=new Map();
      const moveOrUnlink=[];
      const feedbackOnly=[];
      for (const entry of entries) {
        if (entry.action!==entry.item.action) feedbackOnly.push(entry);
        else if (!entry.item.from && !entry.item.inTarget) {
          let list=addGroups.get(entry.item.to);
          if (!list) { list=[]; addGroups.set(entry.item.to,list); }
          list.push(entry);
        } else moveOrUnlink.push(entry);
      }

      for (const [toAlbum, groupEntries] of addGroups) {
        const ready=[];
        for (const entry of groupEntries) {
          try {
            await validateAsset(entry.item,true);
            const was=await contains(entry.item.id);check();
            const other=targets.find(id=>id!==entry.item.to);
            if (was.has(entry.item.to)!==entry.item.inTarget || was.has(other)!==entry.item.inOther) fail('照片归属已变化，请重新扫描。');
            ready.push(entry);
          } catch(e) {
            if (!e.reviewStatus) throw e;
            failed.push({ticket:entry.item.ticket,id:entry.item.id,message:e.message,status:e.reviewStatus});
          }
        }
        if (ready.length>0) {
          await checkReferences(ctx,job);
          markWriting();
          ambiguousWrite=true;
          const ids=ready.map(e=>e.item.id);
          const receipt=await add(toAlbum,ids,ctx.row.api_key);
          check();
          const failedIds=new Set(Array.isArray(receipt?.failedIds)?receipt.failedIds:[]);
          const accounted=(Number(receipt?.added)||0)+(Number(receipt?.duplicates)||0)+failedIds.size;
          const receiptValid=accounted===ids.length && (!receipt?.failedCount || receipt.failedCount===failedIds.size);
          if (!receiptValid) {
            fail(receipt?.errorMessage||'加入未确认，请重新扫描。',502);
          }
          const confirmed=[];
          for (const entry of ready) {
            if (failedIds.has(entry.item.id)) {
              failed.push({ticket:entry.item.ticket,id:entry.item.id,message:receipt.errorMessage||'加入未确认，请重试。',status:502});
              continue;
            }
            const after=await contains(entry.item.id);check();
            if (!after.has(toAlbum)) {
              fail('变更未完全确认，请重新扫描。',502);
            }
            confirmed.push(entry);
          }
          const renewed=confirmed.length ? await afterWrite(ctx,job,toAlbum,confirmed.map(e=>e.item.id)) : await checkReferences(ctx,job);
          for (const entry of confirmed) {
            applyFeedbackAndRemove(ctx,job,pair,entry.item,entry.action);
            completed.add(entry.item.ticket);
            applied++;
          }
          ambiguousWrite=false;
          if (!renewed) return stoppedReceipt();
        }
      }

      for (const entry of moveOrUnlink) {
        const {item,action}=entry;
        try {
          await validateAsset(item,true);
          const was=await contains(item.id);check();
          const other=targets.find(id=>id!==item.to);
          if (was.has(item.to)!==item.inTarget || was.has(other)!==item.inOther) fail('照片归属已变化，请重新扫描。');
        } catch(e) {
          if (!e.reviewStatus) throw e;
          failed.push({ticket:item.ticket,id:item.id,message:e.message,status:e.reviewStatus});
          continue;
        }
        if (!item.inTarget) {
          await checkReferences(ctx,job);
          markWriting();
          ambiguousWrite=true;
          const receipt=await add(item.to,[item.id],ctx.row.api_key);
          check();
          const explicitFail = receipt && receipt.allFailed === true && receipt.added === 0 && receipt.duplicates === 0;
          if (explicitFail) {
            ambiguousWrite=false;
            failed.push({ticket:item.ticket,id:item.id,message:'加入未确认，未移出原相册，请重试。',status:502});
            continue;
          }
          if (receipt.failedCount || receipt.added+receipt.duplicates!==1) {
            fail('加入未确认，未移出原相册，请重新扫描。',502);
          }
          if (!await afterWrite(ctx,job,item.to,[item.id])) return stoppedReceipt(item);
        }
        ambiguousWrite=true;
        await validatePair();
        await validateAsset(item,true);
        const now=await contains(item.id);check();
        if (!now.has(item.to) || !now.has(item.from)) {
          fail('未确认两册归属，已停止移出，请重新扫描。');
        }
        await checkReferences(ctx,job);
        markWriting();
        const res=await ctx.send(`/api/albums/${item.from}/assets`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[item.id]}),timeoutMs:20000});
        if (!res.ok) {
          fail('目标相册已包含照片，移出未确认，请重新扫描。',502);
        }
        await res.body?.cancel();
        const after=await contains(item.id);check();
        if (!after.has(item.to) || after.has(item.from)) {
          fail('变更未完全确认，请重新扫描。');
        }
        const renewed=await afterWrite(ctx,job,item.from,[item.id],true);
        applyFeedbackAndRemove(ctx,job,pair,item,action);
        completed.add(item.ticket);
        applied++;
        ambiguousWrite=false;
        if (!renewed) return stoppedReceipt();
      }

      const verifiedFeedback=[];
      for (const entry of feedbackOnly) {
        try {
          await validateAsset(entry.item,false);
          verifiedFeedback.push(entry);
        } catch(e) {
          if (!e.reviewStatus) throw e;
          failed.push({ticket:entry.item.ticket,id:entry.item.id,message:e.message,status:e.reviewStatus});
        }
      }
      if (verifiedFeedback.length) await checkReferences(ctx,job);
      for (const entry of verifiedFeedback) {
        applyFeedbackAndRemove(ctx,job,pair,entry.item,entry.action);
        if (entry.action==='neither') neither++; else kept++;
      }

      job.touched=Date.now();
      const succeeded=applied+kept+neither;
      if (succeeded===0 && failed.length>0) {
        fail(failed[0].message, failed[0].status || 409);
      }
      const counts={add:job.items.filter(x=>!x.from).length,fix:job.items.filter(x=>x.from).length};
      let retryBatchId=null;
      if (failed.length>0) {
        const failedSample=failed[0];
        const sampleItem=job.items.find(x=>x.ticket===failedSample.ticket);
        if (sampleItem) {
          const sampleView=sampleItem.from?'fix':'add';
          const bSize=clampBatchSize(body.batchSize);
          const bMap=batchMapFor(job,sampleView,bSize);
          retryBatchId=bMap.get(sampleItem.ticket) || (typeof body.batchId==='string' && body.batchId.trim() ? body.batchId.trim() : null);
        }
      }
      const payload={
        ok:true,
        partial:failed.length>0,
        applied,kept,neither,
        retryBatchId,
        failed:failed.map(({ticket,id,message})=>({ticket,id,message})),
        counts
      };
      recordCompletedRequest(job,reqKey,payload);
      return payload;
    } catch(e) {
      // 仅参考换版可保留已确认的回执，不吞掉撤权、换绑或其他冲突。
      if (applied>0 && e.reviewStatus===409 && e.referenceChanged===true) return stoppedReceipt();
      if (ambiguousWrite) { job.state='error';job.items=[];job.message='部分操作可能已生效，请重新扫描核对。'; }
      throw e;
    } finally {
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
      if (job.state==='error') store.remove(job.key);
      else if (jobs.get(job.key)===job && (job.items!==before || wrote)) store.save(job);
    }
  });

  route('post','/:kind/decide',async ctx=>{
    const {ticket,action}=ctx.req.body||{};
    const job=await livePetJob(ctx,jobFor(ctx)), pair=ctx.kind==='family' ? job?.scope : current(ctx);
    const targets=job?.targets || pair?.albums || [];
    const item=job?.items.find(x=>x.ticket===ticket);
    if (!item || job.state!=='ready' || locked.has(ctx.owner)) fail('这条建议已变化，请刷新。');
    if (![item.action,'keep',...(petLike(ctx.kind)?['neither']:[])].includes(action)) fail('请确认具体操作。',400);
    locked.add(ctx.owner);
    let wrote=false;
    const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
    const contains=async()=>{
      const list=await ctx.read(`/api/albums?assetId=${item.id}`);
      if (!Array.isArray(list) || list.some(a=>!valid(a?.id))) fail('无法确认照片归属。',502);
      return new Set(list.map(a=>a.id));
    };
    const validate=async()=>{
      const selected=await decisionAlbums(ctx,job,pair);
      familyAddOnly(ctx,selected,item,action===item.action);
      const asset=await ctx.read(`/api/assets/${item.id}`);
      if (asset?.id!==item.id || !isPhoto(asset,ctx)) fail('照片不可用，请重新扫描。');
      if (ctx.kind==='people' && action===item.action && (!eligibleFace(asset,pair.people[pair.albums.indexOf(item.to)]) ||
          (item.from && (asset.people.length!==1 || asset.people[0].faces.length!==1)))) fail('人物分组已变化，请重新扫描。');
      check();
    };
    try {
      await validate();
      if (action===item.action) {
        const was=await contains();check();
        const other=targets.find(id=>id!==item.to);
        if (was.has(item.to)!==item.inTarget || was.has(other)!==item.inOther) fail('照片归属已变化，请重新扫描。');
        if (!item.inTarget) {
          await checkReferences(ctx,job);
          if (!wrote) store.removeStrict(job.key);
          wrote=true;
          const receipt=await add(item.to,[item.id],ctx.row.api_key);
          if (receipt.failedCount || receipt.added+receipt.duplicates!==1) fail('加入未确认，未移出原相册，请重新扫描。',502);
          if (item.from && !await afterWrite(ctx,job,item.to,[item.id])) {
            return {ok:false,added:true,rescanRequired:true,message:'已加入目标相册，参考已变化，未移出原相册。'};
          }
        }
        if (item.from) {
          await validate();const now=await contains();check();
          if (!now.has(item.to) || !now.has(item.from)) fail('未确认两册归属，已停止移出，请重新扫描。');
          await checkReferences(ctx,job);
          if (!wrote) store.removeStrict(job.key);
          wrote=true;
          const res=await ctx.send(`/api/albums/${item.from}/assets`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[item.id]}),timeoutMs:20000});
          if (!res.ok) fail('目标相册已包含照片，移出未确认，请重新扫描。',502);
          await res.body?.cancel();
        }
        const after=await contains();check();
        if (!after.has(item.to) || (item.from && after.has(item.from))) fail('变更未完全确认，请重新扫描。');
      }
      const renewed=wrote ? await afterWrite(ctx,job,item.from || item.to,[item.id],!!item.from) : await checkReferences(ctx,job);
      if (renewed) check();
      applyFeedbackAndRemove(ctx,job,pair,item,action);
      if (!renewed) return {ok:true,rescanRequired:true,message:'已完成，参考相册已变化，请重新扫描。'};
      store.save(job);
      return {ok:true};
    } catch(e) {
      if (wrote) { job.state='error';job.items=[];job.message='部分操作可能已生效，请重新扫描核对。';store.remove(job.key); }
      throw e;
    } finally {
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
    }
  });
  const scheduleReviews = async (user,row,list,force)=>{
    const ctx=context(user,row);
    const own=pairs(db(),ctx.owner).some(p=>p.kind==='pets') ? await albums(ctx) : [];
    autoScan(ctx,pairs(db(),ctx.owner),familyPairs(ctx,list),force,own);
  };
  scheduleReviews.purgeUser = purgeUser;
  return scheduleReviews;
}
module.exports={install,init,petReady,petRuntime,reviewStore,jobKey,featureUserDir,featureKey,managed,managedAmong,kindsAmong,plan,buildBatches,eligibleFace,pairs,DEFAULT_BATCH_SIZE,MAX_BATCH_SIZE};
