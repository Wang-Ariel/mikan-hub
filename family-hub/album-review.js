"use strict";

// A scan is read-only. Only a current, owner-bound suggestion can be applied.
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = '/api/family/photos/album-review';
const jobTTL = 6 * 3600 * 1000;
const maxPhotos = 50000;
const PAGE = 48;
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { reviewStatus: status }); };
const hash = value => createHash('sha256').update(value).digest('hex');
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
function pairKey(p) { return JSON.stringify([p.kind, p.albums, p.people]); }
function feedback(db, owner, p) {
  return new Map(db.prepare('SELECT asset,choice FROM subject_feedback WHERE owner=? AND pair=?')
    .all(owner, pairKey(p)).map(x => [x.asset, x.choice]));
}

// A co-occurrence never implies a wrong album. A duplicate needs only an unlink.
function plan(matches, albums, present, choices, groupShots = new Set()) {
  const results = [];
  for (const [id, targets] of matches) {
    const choice = choices.get(id);
    if (choice === 'keep' || choice === 'neither') continue;
    for (const target of targets) {
      const other = 1 - target;
      const inTarget = present[target].has(id);
      const inOther = present[other].has(id);
      const from = targets.length === 1 && !groupShots.has(id) && inOther ? albums[other] : null;
      if (inTarget && !from) continue;
      results.push({ ticket: randomUUID(), id, to: albums[target], from, inTarget, inOther,
        action: !from ? 'add' : inTarget ? 'unlink' : 'move' });
    }
  }
  return results;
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
async function runPetWorker(job, records, thumbnail, cache, check) {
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
      if (!reply.ok) fail('宠物特征提取未完成',502);
      job.processed++;
    }
    const { matches } = await exchange({finish:true});
    const known = new Set(records.map(x=>x.id));
    if (!Array.isArray(matches) || matches.some(([id,i])=>!known.has(id) || (i!==0 && i!==1))) fail('模型输出异常',502);
    return new Map(matches.map(([id,i])=>[id,[i]]));
  } finally { delete job.stop; lines.close(); child.stdin.end(); child.kill(); }
}

function install(app, deps) {
  const { auth, binding, snapshot, verify, db, get, request, albumIds, ownerOf, add, invalidate, uuid, cacheDir } = deps;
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
        if (kind && !['pets','people'].includes(kind)) fail('无效的分类',400);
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
  const current = ctx => pairs(db(),ctx.owner).find(p=>p.kind===ctx.kind);
  function jobFor(ctx) {
    const j = jobs.get(ctx.key);
    return j && j.userId === ctx.user.id && verify(ctx.user,j.snap).ok && j.rev===current(ctx)?.rev ? j : null;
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
  route('get','',async ctx=>({albums:await albums(ctx), pairs:pairs(db(),ctx.owner), petReady:petReady()}));
  route('put','/:kind',async ctx=>{
    const body=ctx.req.body || {};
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
    const check=()=>{
      ctx.check();
      if (jobs.get(ctx.key)!==job || current(ctx)?.rev!==job.rev) fail('配置已变更，请重新扫描。');
    };
    const selected=await ensurePair(ctx,pair);
    const present=[];
    for (const a of selected) {
      check();const index=await albumIds(a.id,ctx.row.api_key);
      if (!index.complete || !Number.isInteger(a.count) || index.ids.size!==a.count) fail('相册索引不完整，未生成建议。请刷新重试。',502);
      present.push(index.ids);
    }
    const choices=feedback(db(),ctx.owner,pair);
    let matches;
    const groupShots = new Set();
    if (ctx.kind==='pets') {
      const images=await search(ctx,{visibility:'timeline'},check);
      for (const [id,item] of await search(ctx,{visibility:'archive'},check)) images.set(id,item);
      if (images.size>maxPhotos) fail('照片数量超出本次扫描上限。',422);
      const records=[];
      for (const [id,item] of images) {
        const bits=present.map(s=>s.has(id)),choice=choices.get(id);
        const label=choice==='neither'?2:pair.albums.includes(choice)?pair.albums.indexOf(choice):bits[0]===bits[1]?-1:bits.indexOf(true);
        records.push({...item,label,both:bits[0] && bits[1],confirmed:!!choice && pair.albums.includes(choice)});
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
      matches=await runPetWorker(job,records,thumbnail,path.join(cacheDir,hash(ctx.owner)),check);
    } else {
      const found=[];
      for (const person of pair.people) found.push(await search(ctx,{personIds:[person]},check));
      const ids=new Set([...found[0].keys(),...found[1].keys()]);
      job.total=ids.size;matches=new Map();
      for (const id of ids) {
        check();const asset=await ctx.read(`/api/assets/${id}`);job.processed++;
        if (asset?.id!==id || !isPhoto(asset,ctx)) continue;
        if (!Array.isArray(asset.people) || !asset.people.some(p=>p.faces?.length)) { job.skipped++;continue; }
        const targets=[0,1].filter(i=>found[i].has(id) && eligibleFace(asset,pair.people[i]));
        // A second detection or group membership vetoes removal, even if it was edge-filtered.
        if (asset.people.length>1 || asset.people[0].faces.length>1 || (found[0].has(id) && found[1].has(id))) groupShots.add(id);
        if (targets.length) matches.set(id,targets);
      }
    }
    check();
    job.items=plan(matches,pair.albums,present,choices,groupShots);
    job.albums=selected;job.state='ready';job.touched=Date.now();
  }
  route('post','/:kind/scan',ctx=>{
    const pair=current(ctx);
    if (!pair || pair.rev!==ctx.req.body?.rev) fail('请先设置要整理的相册。');
    if (ctx.kind==='pets' && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
    if (locked.has(ctx.owner)) fail('请等待本次操作完成。');
    if (jobFor(ctx)?.state==='scanning') return {ok:true};
    const active = [...jobs.values()].filter(j=>j.state==='scanning');
    if (active.length>=2 || (ctx.kind==='pets' && active.some(j=>j.kind==='pets'))) fail('已有扫描正在运行，请稍后再试。',429);
    const job={kind:ctx.kind,userId:ctx.user.id,snap:ctx.snap,rev:pair.rev,touched:Date.now(),state:'scanning',processed:0,total:0,skipped:0,items:[]};
    jobs.set(ctx.key,job);
    scan(ctx,pair,job).catch(e=>{job.state='error';job.message=e.reviewStatus?e.message:'扫描未完成，请检查云相册及模型服务。';});
    return {ok:true};
  });
  route('get','/:kind/status',ctx=>{
    const job=jobFor(ctx);
    if (!job) return {state:'idle'};
    const {state,processed,total,skipped,message,items}=job;
    const selected=ctx.req.query.view==='fix'?'fix':'add';
    const additions=items.filter(x=>!x.from), fixes=items.filter(x=>x.from);
    const list=selected==='fix'?fixes:additions;
    const offset=Math.max(0,Math.min(Number.parseInt(ctx.req.query.offset,10)||0,Math.floor(Math.max(0,list.length-1)/PAGE)*PAGE));
    return {state,processed,total,skipped,message,counts:{add:additions.length,fix:fixes.length},offset,
      albums:job.albums,items:list.slice(offset,offset+PAGE),more:offset+PAGE<list.length};
  });
  route('post','/:kind/stop',ctx=>{
    const job=jobFor(ctx);
    if (job?.state==='scanning') { jobs.delete(ctx.key); job.stop?.(); }
    return {ok:true};
  });

  route('post','/:kind/decide',async ctx=>{
    const {ticket,action}=ctx.req.body||{};
    const job=jobFor(ctx), pair=current(ctx);
    const item=job?.items.find(x=>x.ticket===ticket);
    if (!item || job.state!=='ready' || locked.has(ctx.owner)) fail('这条建议已变化，请刷新。');
    if (![item.action,'keep',...(ctx.kind==='pets'?['neither']:[])].includes(action)) fail('请确认具体操作。',400);
    locked.add(ctx.owner);
    let wrote=false;
    const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
    const contains=async()=>{
      const list=await ctx.read(`/api/albums?assetId=${item.id}`);
      if (!Array.isArray(list) || list.some(a=>!valid(a?.id))) fail('无法确认照片归属。',502);
      return new Set(list.map(a=>a.id));
    };
    const validate=async()=>{
      const selected=await ensurePair(ctx,pair);
      if (selected.some((a,i)=>a.name!==job.albums[i].name || a.shared!==job.albums[i].shared)) fail('相册名称或共享状态已改变，请重新扫描。');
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
        const other=pair.albums.find(id=>id!==item.to);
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
      const choice=action===item.action?item.to:action;
      db().prepare('INSERT OR REPLACE INTO subject_feedback(owner,pair,asset,choice) VALUES(?,?,?,?)')
        .run(ctx.owner,pairKey(pair),item.id,choice);
      job.items=job.items.filter(x=>x.ticket!==ticket && (action===item.action || x.id!==item.id));
      for (const pending of job.items) if (pending.id===item.id && pending.to!==item.to) pending.inOther=true;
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
module.exports={install,init,managed,plan,eligibleFace,pairs};
