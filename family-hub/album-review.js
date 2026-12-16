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
function clampBatchSize(raw) {
  if (raw == null || raw === '') return DEFAULT_BATCH_SIZE;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, parsed);
}
const petDir = process.env.PET_REVIEW_DIR;
const models = process.env.PET_MODEL_DIR;
function petReady() {
  return !!(petDir && models && fs.existsSync(path.join(petDir, 'worker.py')) &&
    ['yolov10n', 'dinov2-small'].every(m => fs.existsSync(path.join(models, m, 'onnx', 'model.onnx'))));
}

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
async function runPetWorker(job, records, thumbnail, cache, check, meta = null, single = false) {
  if (!petReady()) fail('宠物模型未就绪，请检查本机模型和运行环境。', 503);
  const child = spawn(process.env.PET_PYTHON || 'python3', ['-B', '-u', path.join(petDir,'worker.py'), models, cache], {
    stdio: ['pipe','pipe','ignore'], windowsHide: true,
    env: { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, PYTHONIOENCODING:'utf-8',
      OPENBLAS_NUM_THREADS:'1', OMP_NUM_THREADS:'1', MKL_NUM_THREADS:'1' }
  });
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
    for (const rec of records) {
      let reply = await exchange(rec);
      if (reply.need) reply = await exchange({bytes:await thumbnail(rec.id)});
      if (job.verify && job.processed % 50 === 49) await job.verify();
      if (!reply.ok) fail('宠物特征提取未完成',502);
      job.processed++;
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
  } finally { delete job.stop; lines.close(); child.stdin.end(); child.kill(); }
}

function install(app, deps) {
  const { auth, binding, snapshot, verify, db, get, request, albumIds, ownerOf, add, invalidate, uuid, cacheDir } = deps;
  const petLike = kind => kind === 'pets' || kind === 'family';
  const jobs = new Map();
  const locked = new Set();
  const valid = id => typeof id === 'string' && uuid.test(id);
  const cleanup = setInterval(() => {
    for (const [key,j] of jobs) if (Date.now() - j.touched > jobTTL) { jobs.delete(key); j.stop?.(); }
  }, 60000);
  cleanup.unref();
  function route(method, suffix, action) {
    app[method](ROOT + suffix, async (req,res) => {
      res.set('Cache-Control','private, no-store');
      try {
        const user = auth(req);
        if (!user) fail('请先登录',401);
        const row = binding(user), snap = snapshot(user,row);
        if (!snap?.immichUserId) fail('请先绑定云相册',412);
        const owner = snap.immichUserId;
        const kind = req.params.kind;
        if (kind && !['pets','people','family'].includes(kind)) fail('无效的分类',400);
        const key = JSON.stringify([owner, kind]);
        const check = () => { if (!verify(user,snap).ok) fail('云相册账号已变化，请重新进入。'); };
        const read = async url => { check(); const result=await get(url,row.api_key); check(); return result; };
        const send = async (url, opts) => { check();const r=await request(url,row.api_key,opts);check();return r; };
        const context = {user,owner,row,kind,key,check,read,send,snap,req};
        const result = await action(context);
        check(); res.json(result);
      } catch(e) {
        res.status(e.reviewStatus || 502).json({message:e.reviewStatus ? e.message : '未能核实云相册数据，请重试。'});
      }
    });
  }
  const current = ctx => ctx.kind==='family' ? null : pairs(db(),ctx.owner).find(p=>p.kind===ctx.kind);
  // 家人共享的宠物任务另行按当前可见范围核验（familyLive），这里只核对账号。
  function jobFor(ctx) {
    const j = jobs.get(ctx.key);
    return j && j.userId === ctx.user.id && verify(ctx.user,j.snap).ok && (ctx.kind==='family' || j.rev===current(ctx)?.rev) ? j : null;
  }
  // 本人共享列表中他人拥有、本人是成员的相册；未共享给本人的相册 Immich 不会返回。
  async function sharedList(ctx) {
    const list = await ctx.read('/api/albums?shared=true');
    if (!Array.isArray(list)) fail('无法读取共享相册',502);
    return list.filter(a=>valid(a?.id) && ownerOf(a) && ownerOf(a)!==ctx.owner).map(a=>{
      const me = (a.albumUsers||[]).find(u=>u?.user?.id===ctx.owner && String(u.role||'').toLowerCase()!=='owner');
      return {id:a.id, name:a.albumName || '未命名相册', ownerId:ownerOf(a), isMember:!!me,
        canAdd:String(me?.role||'').toLowerCase()==='editor', shared:true, count:a.assetCount};
    }).filter(a=>a.isMember);
  }
  // 按单本开放：每位所有者的宠物相册中共享给本人的那一本或两本；rev 只由可见范围决定。
  async function familyPairs(ctx) {
    const visible = await sharedList(ctx);
    const rows = petAlbumsAmong(db(), ctx.owner, visible.map(a=>a.id));
    return familyShare.visibleSharedPetPairs(rows, visible, ctx.owner)
      .map(p=>({source:p.owner, rev:p.rev, albums:p.albums.map(({id,name,canAdd,count})=>({id,name,canAdd,count,shared:true}))}));
  }
  async function ensureFamily(ctx,scope) {
    const found = (await familyPairs(ctx)).find(p=>p.source===scope?.source && p.rev===scope?.rev);
    if (!found) fail('家人已调整宠物相册共享，请重新进入。',403);
    if (!found.albums.some(a=>a.canAdd)) fail('需要相册所有者开启编辑权限后才能加入。',403);
    return found.albums;
  }
  // 共享范围或权限一变就作废旧任务并停止识别进程：旧结果基于旧参考集，不能只过滤输出。
  async function familyLive(ctx,job) {
    if (ctx.kind!=='family' || !job) return job;
    try {
      const albumsNow = await ensureFamily(ctx,job.scope);
      if (JSON.stringify(albumsNow.map(a=>[a.id,a.canAdd])) !== JSON.stringify(job.access)) fail('家人已调整宠物相册共享，请重新进入。',403);
      return job;
    } catch (e) {
      if (e.reviewStatus===403 && jobs.get(ctx.key)===job) { jobs.delete(ctx.key); job.state='revoked'; job.items=[]; job.stop?.(); }
      throw e;
    }
  }
  async function albums(ctx) {
    const list = await ctx.read('/api/albums');
    if (!Array.isArray(list)) fail('无法读取相册列表',502);
    return list.filter(a=>valid(a?.id) && ownerOf(a)===ctx.owner)
      .map(a=>({id:a.id, name:a.albumName || '未命名相册', shared:!!a.shared || (a.albumUsers?.length||0)>1, count:a.assetCount}));
  }
  async function ensurePair(ctx,pair) {
    const list = await albums(ctx);
    const selected = pair.albums.map(id=>list.find(a=>a.id===id));
    if (selected.some(a=>!a)) fail('相册已移除或当前账号不是所有者，请重新设置。',403);
    return selected;
  }
  route('get','',async ctx=>({albums:await albums(ctx), pairs:pairs(db(),ctx.owner), petReady:petReady(),
    shared:await familyPairs(ctx)}));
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
    jobs.get(ctx.key)?.stop?.();jobs.delete(ctx.key);invalidate(ctx.user.id,ctx.owner);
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
  async function scan(ctx,pair,job) {
    const family = ctx.kind==='family';
    const check=()=>{
      ctx.check();
      if (jobs.get(ctx.key)!==job || (!family && current(ctx)?.rev!==job.rev)) fail('配置已变更，请重新扫描。');
    };
    // 家人路径：目标只含本人可见的相册；只共享了一本时单目标识别，另一本完全不参与。
    const selected=family ? job.selected : await ensurePair(ctx,pair);
    const targets=family ? selected.map(a=>a.id) : pair.albums;
    const single=family && targets.length===1;
    const present=[], rows=new Map();
    for (const a of selected) {
      check();const index=await albumIds(a.id,ctx.row.api_key,family ? {rows:true} : undefined);
      if (!index.complete || !Number.isInteger(a.count) || index.ids.size!==a.count) fail('相册索引不完整，未生成建议。请刷新重试。',502);
      present.push(index.ids);
      for (const [id,row] of index.rows || []) rows.set(id,row);
    }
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
      if (family) {
        // 参考样本只来自共享给本人的相册（经本人密钥读取）；候选只来自本人自己的照片。
        await familyLive(ctx,job);
        own = new Set(images.keys());
        for (const id of new Set([...present[0],...present[1]])) {
          const row=rows.get(id);
          if (own.has(id) || !row || row.isImage===false) continue;
          const bits=present.map(s=>s.has(id));
          records.push({id,date:row.day,stamp:row.thumbhash,label:bits[0]===bits[1]?-1:bits.indexOf(true),both:bits[0]&&bits[1],confirmed:false});
        }
      }
      for (const [id,item] of images) {
        itemMeta.set(id, { date: item.date || '' });
        const bits=present.map(s=>s.has(id)),choice=choices.get(id);
        const label=choice==='neither'?2:targets.includes(choice)?targets.indexOf(choice):bits[0]===bits[1]?-1:bits.indexOf(true);
        records.push({...item,label,both:bits[0] && bits[1],confirmed:!!choice && targets.includes(choice)});
      }
      job.total=records.length;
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
      if (family) job.verify=()=>familyLive(ctx,job);
      matches=await runPetWorker(job,records,thumbnail,path.join(cacheDir,hash(ctx.owner)),check,itemMeta,single);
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
      // 发布前再核验一次可见范围；成员只把自己的照片加入可编辑的共享相册，不动他人的照片。
      await familyLive(ctx,job);check();
      const addable=new Set(selected.filter(a=>a.canAdd).map(a=>a.id));
      items=items.filter(x=>own.has(x.id) && !x.from && !x.inTarget && addable.has(x.to));
    }
    job.items=items;job.targets=targets;
    job.albums=selected;job.state='ready';job.touched=Date.now();
  }
  route('post','/:kind/scan',async ctx=>{
    const body=ctx.req.body||{};
    const family=ctx.kind==='family';
    if (petLike(ctx.kind) && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
    let pair=current(ctx), scope=null, selected=null;
    if (family) {
      // 开始前核实所选家人相册仍共享给本人且至少一本可编辑；不可见时不创建任务。
      scope={source:typeof body.source==='string'?body.source:'', rev:typeof body.rev==='string'?body.rev:''};
      try {
        selected=await ensureFamily(ctx,scope);
      } catch (e) {
        // 已不可见：同时核验并作废本人现有的家人扫描任务（停止识别进程），不留下 scanning 僵尸态。
        if (e.reviewStatus===403) await familyLive(ctx,jobFor(ctx)).catch(()=>{});
        throw e;
      }
      scope.albums=selected.map(a=>a.id);
      pair=scope;
    } else if (!pair || pair.rev!==body.rev) fail('请先设置要整理的相册。');
    if (locked.has(ctx.owner)) fail('请等待本次操作完成。');
    const running=jobFor(ctx);
    if (running?.state==='scanning' && running.rev===pair.rev && running.source===scope?.source) return {ok:true};
    const active = [...jobs.values()].filter(j=>j.state==='scanning' && j!==running);
    if (active.length>=2 || (petLike(ctx.kind) && active.some(j=>petLike(j.kind)))) fail('已有扫描正在运行，请稍后再试。',429);
    running?.stop?.();
    const job={id:randomUUID(),kind:ctx.kind,userId:ctx.user.id,snap:ctx.snap,rev:pair.rev,touched:Date.now(),state:'scanning',processed:0,total:0,skipped:0,items:[],deferred:new Map(),batchMaps:new Map(),deferSeq:0,completedRequests:new Map(),
      ...(family ? {source:scope.source,scope,selected,access:selected.map(a=>[a.id,a.canAdd])} : {})};
    jobs.set(ctx.key,job);
    scan(ctx,pair,job).catch(e=>{job.state='error';job.message=e.reviewStatus?e.message:'扫描未完成，请检查云相册及模型服务。';});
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
    const job=await familyLive(ctx,jobFor(ctx));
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
      state,jobId:job.id,processed,total,skipped,message,
      counts:{add:additions.length,fix:fixes.length},
      offset,batchSize,batchIndex,
      totalBatches:batches.length,
      remainingBatches:Math.max(0,batches.length-1),
      remainingItems:list.length,
      otherBatchItems:Math.max(0,list.length-(activeBatch?activeBatch.count:0)),
      albums:job.albums,
      ...(job.source ? {source:job.source,rev:job.rev} : {}),
      batches:batches.map(summarizeBatch),
      activeBatch,
      items:list.slice(offset,offset+LEGACY_PAGE),
      more:offset+LEGACY_PAGE<list.length
    };
  });
  route('post','/:kind/stop',ctx=>{
    const job=jobFor(ctx);
    if (job?.state==='scanning') { jobs.delete(ctx.key); job.stop?.(); }
    return {ok:true};
  });
  route('post','/:kind/batch-skip',async ctx=>{
    const job=await familyLive(ctx,jobFor(ctx));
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
    job.items = job.items.filter(x => x.ticket !== item.ticket && (action === item.action || x.id !== item.id));
    for (const pending of job.items) if (pending.id === item.id && pending.to !== item.to) pending.inOther = true;
  }

  // 家人路径的相册核验：只核对本人可见的那几本，目标必须可编辑，只允许加入。
  async function selectedFor(ctx,job,pair) {
    return ctx.kind==='family' ? ensureFamily(ctx,job.scope) : ensurePair(ctx,pair);
  }
  function familyAddOnly(ctx,selected,item,isApply) {
    if (ctx.kind!=='family' || !isApply) return;
    if (item.action!=='add' || item.from) fail('共享相册只支持加入自己的照片。',400);
    if (!selected.find(a=>a.id===item.to)?.canAdd) fail('需要相册所有者开启编辑权限后才能加入。',403);
  }

  route('post','/:kind/batch-decide',async ctx=>{
    const body=ctx.req.body||{};
    const job=await familyLive(ctx,jobFor(ctx)), pair=ctx.kind==='family' ? job?.scope : current(ctx);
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
    const failed=[];
    let applied=0, kept=0, neither=0;
    const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
    const contains=async assetId=>{
      const list=await ctx.read(`/api/albums?assetId=${assetId}`);
      if (!Array.isArray(list) || list.some(a=>!valid(a?.id))) fail('无法确认照片归属。',502);
      return new Set(list.map(a=>a.id));
    };
    const targets=job.targets || pair.albums;
    let liveAlbums=null;
    const validatePair=async()=>{
      const selected=await selectedFor(ctx,job,pair);
      if (selected.length!==job.albums.length || selected.some((a,i)=>a.id!==job.albums[i].id || a.name!==job.albums[i].name || a.shared!==job.albums[i].shared)) fail('相册名称或共享状态已改变，请重新扫描。');
      liveAlbums=selected;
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
          wrote=true;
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
          for (const entry of ready) {
            if (failedIds.has(entry.item.id)) {
              failed.push({ticket:entry.item.ticket,id:entry.item.id,message:receipt.errorMessage||'加入未确认，请重试。',status:502});
              continue;
            }
            const after=await contains(entry.item.id);check();
            if (!after.has(toAlbum)) {
              fail('变更未完全确认，请重新扫描。',502);
            }
            applyFeedbackAndRemove(ctx,job,pair,entry.item,entry.action);
            applied++;
          }
          ambiguousWrite=false;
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
          wrote=true;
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
        }
        ambiguousWrite=true;
        await validatePair();
        await validateAsset(item,true);
        const now=await contains(item.id);check();
        if (!now.has(item.to) || !now.has(item.from)) {
          fail('未确认两册归属，已停止移出，请重新扫描。');
        }
        wrote=true;
        const res=await ctx.send(`/api/albums/${item.from}/assets`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[item.id]}),timeoutMs:20000});
        if (!res.ok) {
          fail('目标相册已包含照片，移出未确认，请重新扫描。',502);
        }
        await res.body?.cancel();
        const after=await contains(item.id);check();
        if (!after.has(item.to) || after.has(item.from)) {
          fail('变更未完全确认，请重新扫描。');
        }
        applyFeedbackAndRemove(ctx,job,pair,item,action);
        applied++;
        ambiguousWrite=false;
      }

      for (const entry of feedbackOnly) {
        try {
          await validateAsset(entry.item,false);
          applyFeedbackAndRemove(ctx,job,pair,entry.item,entry.action);
          if (entry.action==='neither') neither++; else kept++;
        } catch(e) {
          if (!e.reviewStatus) throw e;
          failed.push({ticket:entry.item.ticket,id:entry.item.id,message:e.message,status:e.reviewStatus});
        }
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
      if (ambiguousWrite) { job.state='error';job.items=[];job.message='部分操作可能已生效，请重新扫描核对。'; }
      throw e;
    } finally {
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
    }
  });

  route('post','/:kind/decide',async ctx=>{
    const {ticket,action}=ctx.req.body||{};
    const job=await familyLive(ctx,jobFor(ctx)), pair=ctx.kind==='family' ? job?.scope : current(ctx);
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
      const selected=await selectedFor(ctx,job,pair);
      if (selected.length!==job.albums.length || selected.some((a,i)=>a.id!==job.albums[i].id || a.name!==job.albums[i].name || a.shared!==job.albums[i].shared)) fail('相册名称或共享状态已改变，请重新扫描。');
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
          wrote=true;
          const receipt=await add(item.to,[item.id],ctx.row.api_key);
          if (receipt.failedCount || receipt.added+receipt.duplicates!==1) fail('加入未确认，未移出原相册，请重新扫描。',502);
        }
        if (item.from) {
          await validate();const now=await contains();check();
          if (!now.has(item.to) || !now.has(item.from)) fail('未确认两册归属，已停止移出，请重新扫描。');
          wrote=true;
          const res=await ctx.send(`/api/albums/${item.from}/assets`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[item.id]}),timeoutMs:20000});
          if (!res.ok) fail('目标相册已包含照片，移出未确认，请重新扫描。',502);
          await res.body?.cancel();
        }
        const after=await contains();check();
        if (!after.has(item.to) || (item.from && after.has(item.from))) fail('变更未完全确认，请重新扫描。');
      }
      check();
      applyFeedbackAndRemove(ctx,job,pair,item,action);
      return {ok:true};
    } catch(e) {
      if (wrote) { job.state='error';job.items=[];job.message='部分操作可能已生效，请重新扫描核对。'; }
      throw e;
    } finally {
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
    }
  });
}
module.exports={install,init,managed,managedAmong,kindsAmong,plan,buildBatches,eligibleFace,pairs,DEFAULT_BATCH_SIZE,MAX_BATCH_SIZE};
