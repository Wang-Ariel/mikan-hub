import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './fixture-server.mjs';
import review from '../family-hub/album-review.js';

// === 1. Pure buildBatches unit tests (empty, over-cap split, clamp, grouping, sort, cross-batch dedup, defer FIFO) ===
{
  assert.deepEqual(review.buildBatches([]), []);
  const albA = randomUUID(), albB = randomUUID();
  const many = Array.from({ length: 55 }, (_, i) => ({
    ticket: `t-${i}`,
    id: `asset-${String(i).padStart(3, '0')}`,
    to: albA,
    from: null,
    inTarget: false,
    inOther: false,
    action: 'add',
    date: `2026-03-${String((i % 28) + 1).padStart(2, '0')}`,
    score: null,
  }));
  const defaultSplit = review.buildBatches(many);
  assert.deepEqual(defaultSplit.map(b => b.count), [24, 24, 7]);
  assert.equal(defaultSplit[0].items[0].date, '2026-03-28');
  assert.equal(defaultSplit[0].endDate, '2026-03-28');
  assert.ok(defaultSplit[0].startDate <= defaultSplit[0].endDate);

  // Max cap clamping (>30 -> 30; <=0 / invalid -> default 24)
  assert.deepEqual(review.buildBatches(many, { batchSize: 100 }).map(b => b.count), [30, 25]);
  assert.deepEqual(review.buildBatches(many, { batchSize: 0 }).map(b => b.count), [24, 24, 7]);
  assert.deepEqual(review.buildBatches(many, { batchSize: -5 }).map(b => b.count), [24, 24, 7]);
  assert.deepEqual(review.buildBatches(many, { batchSize: 'bad' }).map(b => b.count), [24, 24, 7]);

  // Confidence score descending takes priority over date, then date desc, then id asc
  const scored = [
    { ticket: 's1', id: 'a1', to: albA, from: null, action: 'add', date: '2026-05-01', score: 0.7 },
    { ticket: 's2', id: 'a2', to: albA, from: null, action: 'add', date: '2026-01-01', score: 0.95 },
    { ticket: 's3', id: 'a3', to: albA, from: null, action: 'add', date: '2026-06-01', score: null },
  ];
  assert.deepEqual(review.buildBatches(scored)[0].items.map(x => x.id), ['a2', 'a1', 'a3']);

  // Cross-batch ticket dedup + intra-group asset dedup, while allowing co-occurrence across two different target albums
  const dupMixed = [
    { ticket: 'u1', id: 'img-1', to: albA, from: null, action: 'add', date: '2026-04-02', score: null },
    { ticket: 'u1', id: 'img-1', to: albA, from: null, action: 'add', date: '2026-04-02', score: null }, // dup ticket
    { ticket: 'u2', id: 'img-1', to: albA, from: null, action: 'add', date: '2026-04-02', score: null }, // dup asset in same group
    { ticket: 'u3', id: 'img-1', to: albB, from: null, action: 'add', date: '2026-04-02', score: null }, // valid co-occurrence in other album
  ];
  const deduped = review.buildBatches(dupMixed, { albumOrder: [albA, albB] });
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].to, albA);
  assert.equal(deduped[0].count, 1);
  assert.equal(deduped[1].to, albB);
  assert.equal(deduped[1].count, 1);

  // Deferred FIFO ordering
  const deferred = new Map([[defaultSplit[0].id, 2], [defaultSplit[1].id, 1]]);
  const reordered = review.buildBatches(many, { deferred });
  assert.deepEqual(reordered.map(b => b.id), [defaultSplit[2].id, defaultSplit[1].id, defaultSplit[0].id]);
  assert.deepEqual(reordered.map(b => b.deferred), [false, true, true]);
}

const [a,b,pa,pb,missing,wrong,both,right,pair,edge,other,fail,stale] = Array.from({length:13},()=>randomUUID()).sort();
const identity = { id: 'immich-u-1' };
const albums = new Map([[a,new Set([right,both])],[b,new Set([wrong,both,fail,stale])]]);
const face = {imageWidth:100,imageHeight:100,boundingBoxX1:20,boundingBoxX2:60,boundingBoxY1:10,boundingBoxY2:60};
const corner = {...face,boundingBoxX1:1,boundingBoxX2:9,boundingBoxY1:4,boundingBoxY2:10};
const asPerson = (id,box=face)=>({id,faces:[box]});
assert.ok(!review.eligibleFace({people:[asPerson(pa,corner)]},pa));
assert.ok(review.eligibleFace({people:[asPerson(pa,{...corner,boundingBoxX1:44,boundingBoxX2:52,boundingBoxY1:40,boundingBoxY2:46})]},pa));
assert.ok(review.eligibleFace({people:[asPerson(pa,{...face,boundingBoxX1:0,boundingBoxX2:28})]},pa));
let photos=[missing,wrong,both,right,pair,edge,other,fail,stale];
const photoDates = new Map();
function asset(id) {
  return {id, ownerId:id===other?'not-owner':identity.id,type:'IMAGE',isTrashed:false,
    fileCreatedAt: photoDates.get(id) || '2026-03-10T08:00:00.000Z',
    people:id===pair?[asPerson(pa),asPerson(pb)]:[asPerson(pa,id===edge?corner:face)]};
}
let degraded=false,hold=false,release,failWrite=false,failDelete=false,onWrite=null;
const failWriteIds = new Set();
const writes=[];
const upstream=http.createServer(async (req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const path=url.pathname;
  const send=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
  const chunks=[];for await (const chunk of req) chunks.push(chunk);
  const data=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};
  if (path==='/api/people') return send({people:[{id:pa,name:'一'},{id:pb,name:'二'}]});
  if (path==='/api/albums') {
    const filter=url.searchParams.get('assetId');
    const owner = req.headers['x-api-key']===ctx?.mockImmich?.restrictedKey ? {id:'immich-u-2'} : identity;
    return send([...albums].filter(([,ids])=>!filter||ids.has(filter)).map(([id,ids])=>({id,albumUsers:[{role:'owner',user:owner}],albumName:id===a?'甲':'乙',assetCount:ids.size+(degraded?1:0),shared:id===a})));
  }
  if (path==='/api/timeline/buckets') return send(url.searchParams.has('albumId')?[{timeBucket:'2025-01-01'}]:[]);
  if (path==='/api/timeline/bucket') return send({id:[...albums.get(url.searchParams.get('albumId'))]});
  if (path==='/api/search/metadata') {
    if (hold) await new Promise(r=>{release=r;});
    if (!data.personIds) return send({assets:{items:[],nextPage:null}});
    const ids=data.personIds[0]===pa?photos:[pair];
    return send({assets:{items:ids.map(asset),nextPage:null}});
  }
  if (path.startsWith('/api/assets/') && req.method==='GET') return send(asset(path.split('/')[3]));
  if (path.endsWith('/assets') && ['PUT','DELETE'].includes(req.method)) {
    const id=path.split('/')[3];
    if (onWrite) onWrite(req.method, id, data);
    if (req.method==='DELETE' && failDelete) return send({message:'delete failed'}, 500);
    const reqIds = Array.isArray(data.ids) ? data.ids : [];
    const receipts = [];
    for (const key of reqIds) {
      writes.push([req.method,id,key]);
      if (req.method==='PUT' && (failWrite || failWriteIds.has(key))) {
        receipts.push({id:key,success:false});
        continue;
      }
      if (req.method==='PUT') albums.get(id).add(key); else albums.get(id).delete(key);
      receipts.push({id:key,success:true});
    }
    return send(receipts);
  }
  return send({},404);
});
await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
let ctx;
const petDir=fs.mkdtempSync(path.join(os.tmpdir(),'review-test-'));
try {
  // 隔离到 Hub 用户 + Immich 绑定 + 类型 + 共享来源，同一绑定的别名也不得命中。
  const dir=path.join(petDir,'store');
  const sample={userId:'account-1',owner:'library',kind:'pets',binding:'binding-1',id:'scan-1',
    rev:'revision-1',configFingerprint:'config-1',scannedAt:Date.now(),targets:[a,b],albums:[{id:a,name:'甲',shared:true},{id:b,name:'乙',shared:false}],items:[]};
  const key=review.jobKey(sample.userId,sample.owner,sample.kind);
  const cache=review.reviewStore(dir);
  cache.save({...sample,snap:{privateContext:true}});
  const restored=review.reviewStore(dir).load();
  assert.equal(restored.get(key).state,'ready');
  assert.equal(restored.get(key).snap,undefined);
  assert.equal(restored.get(key).albums[0].shared,true);
  assert.equal(restored.get(key).albums[1].shared,false,'私有相册 shared:false 必须在快照往返中完整保留');
  assert.ok(!restored.has(review.jobKey('account-2',sample.owner,sample.kind)));
  assert.notEqual(review.jobKey('account-1','library','family','source-a'),review.jobKey('account-1','library','family','source-b'));
  cache.save({...sample,id:'scan-2'});
  assert.equal(cache.load().get(key).id,'scan-2');
  assert.deepEqual(fs.readdirSync(dir),[`${key}.json`]);
  // 严格白名单字段投影：多余字段不带入内存，非法动作组合被拒绝并清理
  fs.writeFileSync(path.join(dir,`${key}.json`),JSON.stringify({
    version:1,status:'ready',...sample,id:'scan-projected',injected:'evil',
    items:[{ticket:'t1',id:missing,to:a,from:null,inTarget:false,inOther:false,action:'add',date:'2026-05-01',extra:'drop'}],
  }));
  const projected=cache.load().get(key);
  assert.equal(projected.id,'scan-projected');
  assert.equal(projected.injected,undefined);
  assert.equal(projected.items[0].extra,undefined);
  fs.writeFileSync(path.join(dir,`${key}.json`),JSON.stringify({
    version:1,status:'ready',...sample,id:'scan-bad-item',
    items:[{ticket:'t2',id:missing,to:a,from:null,inTarget:true,inOther:false,action:'add'}],
  }));
  assert.equal(cache.load().size,0,'非法候选组合不得恢复');
  fs.writeFileSync(path.join(dir,`${key}.json`),'{');
  assert.equal(cache.load().size,0,'损坏的快照不对外提供');
  cache.save({...sample,scannedAt:Date.now()-6*3600000});
  assert.equal(cache.load().size,0);
  assert.deepEqual(fs.readdirSync(dir),[]);
  // 非关键缓存目录不可读（例如被文件占用）时降级为空缓存，绝不阻断 Hub 启动
  const blockedDir=path.join(petDir,'not-a-dir');
  fs.writeFileSync(blockedDir,'x');
  assert.equal(review.reviewStore(blockedDir).load().size,0);
  // 写前严格删盘 removeStrict 遇到无法删除的路径必须 fail-closed（503），不得继续远端写入
  const stuckKey=review.jobKey('account-stuck','library','pets');
  const stuckPath=path.join(dir,`${stuckKey}.json`);
  fs.mkdirSync(stuckPath,{recursive:true});
  fs.writeFileSync(path.join(stuckPath,'hold'),'x');
  assert.throws(()=>cache.removeStrict(stuckKey),err=>err.reviewStatus===503,'写前无法撤销旧快照时必须中止写入');
  fs.rmSync(stuckPath,{recursive:true,force:true});

  ctx=await startFixtureServer({env:{IMMICH_INTERNAL_URL:`http://127.0.0.1:${upstream.address().port}`,PET_REVIEW_DIR:petDir,PET_MODEL_DIR:petDir}});
  const api=async(path='',body,method='GET',cookie=ctx.ownerCookie)=>{
    const r=await fetch(ctx.baseUrl+'/api/family/photos/album-review'+path,{method,headers:{Cookie:cookie,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    const data=await r.json();return {code:r.status,...data};
  };
  const put=(data,kind='people')=>api('/'+kind,data,'PUT');
  const request=(path,data)=>api('/people/'+path,data,'POST');
  const status=(view='add')=>api('/people/status?view='+view);
  const decide=(item,action=item.action)=>request('decide',{ticket:item.ticket,action});
  const config={albums:[a,b],people:[pa,pb]};
  assert.equal((await api('',null,'GET','')).code,401);
  assert.equal((await api()).petReady,false);
  assert.equal((await put(config,'pets')).code,503);
  assert.equal((await put({...config,albums:[a,a]})).code,400);
  assert.equal((await put({...config,albums:[a,randomUUID()]})).code,403);
  const setup=await put(config);assert.equal(setup.code,200,JSON.stringify(setup));const rev=setup.pair.rev;
  assert.equal((await put(config)).code,409);
  const ruleUrl = `${ctx.baseUrl}/api/family/photos/albums/${a}/smart-rule`;
  const options = {headers:{Cookie:ctx.ownerCookie,'Content-Type':'application/json'}};
  const ruleView=await (await fetch(ruleUrl,options)).json();
  assert.equal(ruleView.managed,true);
  assert.equal(ruleView.rule.matchMode,'people','旧版两本相册接口写入统一规则');
  assert.deepEqual(ruleView.rule.personIds,[pa]);
  assert.equal(ruleView.rule.requireConfirm,true);
  // 统一规则后宠物/人物相册可直接在智能规则里编辑，不再 409；规则内容不变时通道版本不变。
  const sameRule=await fetch(ruleUrl,{...options,method:'PUT',body:JSON.stringify({matchMode:'people',personIds:[pa],requireConfirm:true})});
  assert.equal(sameRule.status,200,await sameRule.clone().text());
  assert.equal((await api()).pairs.find(p=>p.kind==='people').rev,rev);
  assert.equal((await fetch(ruleUrl,{...options,method:'PUT',body:JSON.stringify({matchMode:'people',personIds:[]})})).status,400);
  assert.equal((await fetch(ruleUrl,{...options,method:'PUT',body:JSON.stringify({matchMode:'people',personIds:[randomUUID()]})})).status,400);
  const legacy = await fetch(`${ctx.baseUrl}/api/family/photos/recommendations?refresh=1`,options);
  assert.equal(legacy.status,200);
  const snapshot = await legacy.json();
  assert.deepEqual(snapshot.managedAlbums,[a,b]);
  assert.deepEqual(snapshot.addToExisting,[]);
  assert.equal((await api('',null,'GET',ctx.restrictedCookie)).pairs.length,0);
  async function scan() {
    assert.equal((await request('scan',{rev})).code,200);
    return waitForPeople();
  }
  async function waitForPeople() {
    for (let i=0;i<100;i++) {
      const s=await status();if(s.state!=='scanning')return s;
      await new Promise(r=>setTimeout(r,25));
    }
    throw Error('scan timed out');
  }
  const automatic=await waitForPeople();
  assert.equal(automatic.state,'ready','普通推荐请求自动触发人物扫描');
  await ctx.restartHub();
  const afterRestartStatus=await status();
  assert.equal(afterRestartStatus.jobId,automatic.jobId,'重启直接恢复主账号人物建议');
  // 关键回归：重启恢复含私有相册(shared:false)的快照后，不重扫直接提交旧票据必须通过相册元数据核验
  const restoredKeep=await decide(afterRestartStatus.items[0],'keep');
  assert.equal(restoredKeep.code,200,'重启后直接提交恢复快照中的旧票据不得因 shared:false 丢失被 409 误拒');
  await api('?auto=1');
  assert.equal((await status()).jobId,automatic.jobId);
  degraded=true;assert.equal((await scan()).state,'error');degraded=false;
  await api('?auto=1');
  const first=await waitForPeople();assert.equal(first.state,'ready',JSON.stringify(first));
  assert.notEqual(first.jobId,automatic.jobId,'失败后打开探索自动重试');
  assert.deepEqual(first.counts,{add:2,fix:4});assert.equal(writes.length,0);
  const fix=await status('fix');const byId=id=>fix.items.find(i=>i.id===id);
  assert.deepEqual(first.items.map(x=>x.id),[pair,pair]);
  assert.ok(first.items.every(x=>!x.from));
  assert.equal((await api('/people/decide',{ticket:byId(wrong).ticket,action:'move'},'POST',ctx.restrictedCookie)).code,409);
  assert.equal((await decide(byId(wrong),'unlink')).code,400);
  const hubCacheDir=path.join(path.dirname(ctx.hubDbPath),'album-review-cache');
  // 远端写入前先撤销旧磁盘快照，确保写入与本地反馈之间崩溃不会在重启后回魂
  let snapshotClearedBeforeSingleWrite=false;
  onWrite=(method)=>{ if (method==='PUT') snapshotClearedBeforeSingleWrite=fs.readdirSync(hubCacheDir).length===0; };
  assert.equal((await decide(byId(wrong))).code,200);
  onWrite=null;
  assert.equal(snapshotClearedBeforeSingleWrite,true,'单条远端写入前必须先撤销旧快照');
  assert.equal(fs.readdirSync(hubCacheDir).length,1,'单条提交完成后回写最新快照');
  assert.deepEqual(writes,[['PUT',a,wrong],['DELETE',b,wrong]]);
  assert.equal((await decide(byId(wrong))).code,409);
  assert.equal((await decide(byId(both))).code,200);
  assert.deepEqual(writes[2],['DELETE',b,both]);assert.ok(albums.get(a).has(both));
  assert.equal((await decide(first.items[0])).code,200);assert.equal((await decide(first.items[1])).code,200);
  assert.ok(albums.get(a).has(pair) && albums.get(b).has(pair));
  albums.get(b).delete(stale);assert.equal((await decide(byId(stale))).code,409);
  failWrite=true;assert.equal((await decide(byId(fail))).code,502);assert.ok(albums.get(b).has(fail));
  assert.ok(!writes.some(([method,,key])=>method==='DELETE'&&key===fail));
  failWrite=false;const again=await scan();assert.ok(!again.items.some(i=>i.id===missing));
  hold=true;await request('scan',{rev});
  for(let i=0;i<50 && !release;i++) await new Promise(r=>setTimeout(r,15));
  assert.ok(release);hold=false;await request('stop',{rev});release();assert.equal((await status()).state,'idle');
  assert.equal((await put({rev,disable:true})).code,200);
  assert.equal((await (await fetch(ruleUrl,options)).json()).managed,false);
  // Hold the first scan in the mock index, before model inference. No real weights or worker.
  const scripts = ['worker.py', 'recognition.py', 'features.py'].map(name => path.join(petDir, name));
  for (const file of scripts) fs.writeFileSync(file, '# v1');
  for (const model of ['dinov2-small','yolov10n']) {
    const dir=path.join(petDir,model,'onnx');
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'model.onnx'),'');
  }
  const runtime = () => review.petRuntime(petDir, petDir);
  const original = runtime();
  assert.match(original, /^[a-f0-9]{64}$/);
  for (const file of scripts) {
    const changedTime = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, changedTime, changedTime);
    assert.equal(runtime(), original, '仅改变脚本时间不应使增量基线失效');
    fs.writeFileSync(file, '# v2');
    fs.utimesSync(file, changedTime, changedTime);
    assert.notEqual(runtime(), original, '同大小、同时间的脚本内容变化也必须使指纹失效');
    fs.writeFileSync(file, '# v1');
    assert.equal(runtime(), original, '恢复原内容后指纹应完全一致');
  }
  const ownerSetup=await put(config,'pets');
  const otherSetup=await api('/pets',config,'PUT',ctx.restrictedCookie);
  assert.equal(ownerSetup.code,200);assert.equal(otherSetup.code,200,JSON.stringify(otherSetup));
  const petScan=(setup,cookie)=>api('/pets/scan',{rev:setup.pair.rev},'POST',cookie);
  const petStop=(setup,cookie)=>api('/pets/stop',{rev:setup.pair.rev},'POST',cookie);
  const before=writes.length;
  release=null;hold=true;
  assert.equal((await api('?auto=1&force=1')).code,200);
  for(let i=0;i<100 && !release;i++) await new Promise(r=>setTimeout(r,20));
  assert.ok(release);
  assert.equal((await petScan(ownerSetup)).code,200); // same job coalesces
  assert.equal((await petScan(otherSetup,ctx.restrictedCookie)).code,429);
  assert.equal((await petStop(ownerSetup)).code,200);
  hold=false;release();
  assert.equal((await petScan(otherSetup,ctx.restrictedCookie)).code,200);
  assert.equal((await petStop(otherSetup,ctx.restrictedCookie)).code,200);
  assert.equal(writes.length,before);

  // === 2. End-to-end HTTP batch pagination, skip/wraparound, batch-decide, idempotency & partial failure ===
  assert.equal((await put({rev:ownerSetup.pair.rev,disable:true},'pets')).code,200);
  const batchSetup = await put(config, 'people');
  assert.equal(batchSetup.code, 200);
  const batchRev = batchSetup.pair.rev;
  const extraAdd = Array.from({ length: 55 }, () => randomUUID());
  extraAdd.forEach((id, idx) => photoDates.set(id, `2026-04-${String((idx % 28) + 1).padStart(2, '0')}T09:00:00.000Z`));
  const fixMove1 = randomUUID(), fixMove2 = randomUUID(), fixUnlink1 = randomUUID();
  albums.get(b).add(fixMove1);
  albums.get(b).add(fixMove2);
  albums.get(a).add(fixUnlink1);
  albums.get(b).add(fixUnlink1);
  photos = [...extraAdd, fixMove1, fixMove2, fixUnlink1, right];

  assert.equal((await request('scan', { rev: batchRev })).code, 200);
  let readyAdd = null;
  for (let i = 0; i < 120; i++) {
    const s = await api('/people/status?view=add');
    if (s.state !== 'scanning') { readyAdd = s; break; }
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(readyAdd?.state, 'ready', JSON.stringify(readyAdd));
  assert.ok(readyAdd.jobId);
  assert.equal(readyAdd.batchSize, 24);
  assert.equal(readyAdd.counts.add, 55);
  assert.equal(readyAdd.totalBatches, 3);
  assert.equal(readyAdd.remainingBatches, 2);
  assert.equal(readyAdd.remainingItems, 55);
  assert.equal(readyAdd.otherBatchItems, 31);
  assert.deepEqual(readyAdd.batches.map(x => x.count), [24, 24, 7]);
  assert.equal(readyAdd.activeBatch.items.length, 24);
  // 推荐流并行读取同一次扫描的补充/纠错两条通道：jobId 一致、条目互斥
  const [laneAdd, laneFix] = await Promise.all([api('/people/status?view=add&batchSize=24'), api('/people/status?view=fix&batchSize=24')]);
  assert.equal(laneAdd.jobId, readyAdd.jobId);
  assert.equal(laneFix.jobId, readyAdd.jobId);
  assert.equal(laneFix.counts.fix, readyAdd.counts.fix);
  assert.ok(laneFix.counts.fix > 0 && laneFix.activeBatch.items.every(x => x.from));
  assert.ok(laneAdd.activeBatch.items.every(x => !x.from));
  // Legacy 48-item pagination contract remains intact for cached clients
  assert.equal(readyAdd.items.length, 48);
  assert.equal(readyAdd.more, true);
  const legacyPage2 = await api('/people/status?view=add&offset=48');
  assert.equal(legacyPage2.offset, 48);
  assert.equal(legacyPage2.items.length, 7);
  assert.equal(legacyPage2.more, false);

  // batchSize clamping (>30 -> 30)
  const clamped = await api('/people/status?view=add&batchSize=99');
  assert.equal(clamped.batchSize, 30);
  assert.deepEqual(clamped.batches.map(x => x.count), [30, 25]);
  assert.equal(clamped.activeBatch.items.length, 30);

  // Batch skip + refresh state preservation + full-cycle wraparound + negative skip cases
  const b1Id = readyAdd.batches[0].id;
  const b2Id = readyAdd.batches[1].id;
  const b3Id = readyAdd.batches[2].id;
  assert.equal((await request('batch-skip', { view: 'add', batchId: '' })).code, 400);
  assert.equal((await request('batch-skip', { view: 'add', batchId: 'nonexistent' })).code, 409);

  const skip1 = await request('batch-skip', { view: 'add', batchId: b1Id });
  assert.equal(skip1.code, 200);
  assert.equal(skip1.nextBatchId, b2Id);
  assert.equal(skip1.cycled, false);
  const skip2 = await request('batch-skip', { view: 'add', batchId: b2Id });
  assert.equal(skip2.nextBatchId, b3Id);
  assert.equal(skip2.cycled, false);
  // 补充通道换批不影响同一扫描的纠错通道
  const fixAfterSkip = await api('/people/status?view=fix');
  assert.equal(fixAfterSkip.activeBatch.id, laneFix.activeBatch.id);
  assert.ok(fixAfterSkip.batches.every(x => x.deferred === false));
  // Querying a different batchSize (30) must NOT inherit or prune deferred state (esp. b2Id unique to batchSize=24)
  const size30View = await api('/people/status?view=add&batchSize=30');
  assert.equal(size30View.batchSize, 30);
  assert.equal(size30View.batches.every(x => x.deferred === false), true);
  // Fresh GET /status at batchSize=24 (simulating browser refresh) STILL preserves both deferred batches (b1, b2)
  const afterRefresh = await api('/people/status?view=add');
  assert.equal(afterRefresh.activeBatch.id, b3Id);
  assert.deepEqual(afterRefresh.batches.map(x => x.id), [b3Id, b1Id, b2Id]);
  assert.deepEqual(afterRefresh.batches.map(x => x.deferred), [false, true, true]);
  const skip3 = await request('batch-skip', { view: 'add', batchId: b3Id });
  assert.equal(skip3.nextBatchId, b1Id);
  assert.equal(skip3.cycled, true);

  // Batch-decide negative boundary cases (including 31 distinct valid tickets to genuinely test MAX_BATCH_SIZE)
  const b1Status = await api('/people/status?view=add');
  const b2Preview = await api(`/people/status?view=add&batch=${b2Id}`);
  const b1Items = b1Status.activeBatch.items;
  const b2Items = b2Preview.activeBatch.items;
  const thirtyOneDistinct = [...b1Items, ...b2Items.slice(0, 7)].map(it => ({ ticket: it.ticket, action: 'add' }));
  assert.equal(new Set(thirtyOneDistinct.map(x => x.ticket)).size, 31);
  assert.equal((await request('batch-decide', { decisions: [] })).code, 400);
  assert.equal((await request('batch-decide', { decisions: thirtyOneDistinct })).code, 400);
  assert.equal((await request('batch-decide', { decisions: [{ ticket: b1Items[0].ticket, action: 'add' }, { ticket: b1Items[0].ticket, action: 'keep' }] })).code, 400);
  assert.equal((await request('batch-decide', { decisions: [{ ticket: b1Items[0].ticket, action: 'neither' }] })).code, 400);
  assert.equal((await request('batch-decide', { decisions: [{ ticket: randomUUID(), action: 'add' }] })).code, 409);
  assert.equal((await api('/people/batch-decide', { decisions: [{ ticket: b1Items[0].ticket, action: 'add' }] }, 'POST', ctx.restrictedCookie)).code, 409);

  // Partial upstream failure on NON-FIRST batch (Batch 2): item #0 succeeds, item #5 fails -> batchId MUST stay stable!
  const failTarget = b2Items[5];
  failWriteIds.add(failTarget.id);
  let snapshotClearedBeforeBatchWrite=false;
  onWrite=(method)=>{ if (method==='PUT' && !snapshotClearedBeforeBatchWrite) snapshotClearedBeforeBatchWrite=fs.readdirSync(hubCacheDir).length===0; };
  const resPartial = await request('batch-decide', {
    batchId: b2Id,
    batchSize: 24,
    requestId: 'req-batch-partial',
    decisions: b2Items.map(it => ({ ticket: it.ticket, action: 'add' })),
  });
  onWrite=null;
  assert.equal(snapshotClearedBeforeBatchWrite,true,'批量远端写入前必须先撤销旧快照');
  assert.equal(resPartial.code, 200, JSON.stringify(resPartial));
  assert.equal(resPartial.partial, true);
  assert.equal(resPartial.applied, 23);
  assert.equal(resPartial.failed.length, 1);
  assert.equal(resPartial.failed[0].id, failTarget.id);
  assert.equal(resPartial.retryBatchId, b2Id, 'Partial failure on non-first batch must preserve stable batchId');
  assert.equal(resPartial.counts.add, 32); // 24 (b1) + 1 (b2 failed) + 7 (b3)
  failWriteIds.clear();

  // Requesting retryBatchId stays pinned on Batch 2 (1 failed item), does NOT jump to Batch 1!
  const b2RetryStatus = await api(`/people/status?view=add&batch=${resPartial.retryBatchId}`);
  assert.equal(b2RetryStatus.activeBatch.id, b2Id);
  assert.equal(b2RetryStatus.activeBatch.items.length, 1);
  assert.equal(b2RetryStatus.activeBatch.items[0].id, failTarget.id);
  const resRetryB2 = await request('batch-decide', {
    batchId: b2Id,
    requestId: 'req-batch-b2-retry',
    decisions: [{ ticket: b2RetryStatus.activeBatch.items[0].ticket, action: 'add' }],
  });
  assert.equal(resRetryB2.code, 200);
  assert.equal(resRetryB2.applied, 1);
  assert.equal(resRetryB2.counts.add, 31);

  // Batch-decide partial confirm (20 add + 4 keep) on Batch 1 + idempotent replay + duplicate-without-same-requestId 409
  const reqId1 = 'req-batch-add-1';
  const decisions1 = b1Items.map((it, idx) => ({ ticket: it.ticket, action: idx < 20 ? 'add' : 'keep' }));
  const writesBeforeB1 = writes.length;
  const resB1 = await request('batch-decide', { batchId: b1Id, requestId: reqId1, decisions: decisions1 });
  assert.equal(resB1.code, 200, JSON.stringify(resB1));
  assert.equal(resB1.applied, 20);
  assert.equal(resB1.kept, 4);
  assert.equal(resB1.partial, false);
  assert.equal(resB1.counts.add, 7);
  for (let i = 0; i < 20; i++) assert.ok(albums.get(a).has(b1Items[i].id));
  for (let i = 20; i < 24; i++) assert.ok(!albums.get(a).has(b1Items[i].id));
  const writesAfterB1 = writes.length;
  assert.equal(writesAfterB1 - writesBeforeB1, 20);

  // Idempotent replay with same requestId -> 200 cached, 0 extra writes
  const replay = await request('batch-decide', { batchId: b1Id, requestId: reqId1, decisions: decisions1 });
  assert.equal(replay.code, 200);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.applied, 20);
  assert.equal(writes.length, writesAfterB1);

  // Duplicate submission with a NEW requestId on already-processed tickets -> 409, 0 extra writes
  const dupSubmit = await request('batch-decide', { batchId: b1Id, requestId: 'req-dup-new', decisions: decisions1 });
  assert.equal(dupSubmit.code, 409);
  assert.equal(writes.length, writesAfterB1);

  // Finish remaining Batch 3 (7 items) -> reaches true empty batch state
  const bLastStatus = await api('/people/status?view=add');
  assert.equal(bLastStatus.activeBatch.items.length, 7);
  const resLast = await request('batch-decide', {
    requestId: 'req-batch-last',
    decisions: bLastStatus.activeBatch.items.map(it => ({ ticket: it.ticket, action: 'add' })),
  });
  assert.equal(resLast.code, 200);
  assert.equal(resLast.applied, 7);
  assert.equal(resLast.counts.add, 0);
  const emptyAdd = await api('/people/status?view=add');
  assert.equal(emptyAdd.totalBatches, 0);
  assert.equal(emptyAdd.activeBatch, null);
  assert.deepEqual(emptyAdd.batches, []);
  assert.equal(emptyAdd.remainingItems, 0);

  // Fix view batching: move batch (2 items: 1 move + 1 keep) + unlink batch (1 item)
  const fixStatus = await api('/people/status?view=fix');
  assert.equal(fixStatus.counts.fix, 3);
  assert.equal(fixStatus.totalBatches, 2);
  const moveBatch = fixStatus.batches.find(x => x.action === 'move');
  const unlinkBatch = fixStatus.batches.find(x => x.action === 'unlink');
  assert.equal(moveBatch.count, 2);
  assert.equal(unlinkBatch.count, 1);
  const moveDetail = await api(`/people/status?view=fix&batch=${moveBatch.id}`);
  const moveRes = await request('batch-decide', {
    requestId: 'req-fix-move',
    decisions: [
      { ticket: moveDetail.activeBatch.items[0].ticket, action: 'move' },
      { ticket: moveDetail.activeBatch.items[1].ticket, action: 'keep' },
    ],
  });
  assert.equal(moveRes.code, 200);
  assert.equal(moveRes.applied, 1);
  assert.equal(moveRes.kept, 1);
  assert.ok(albums.get(a).has(moveDetail.activeBatch.items[0].id));
  assert.ok(!albums.get(b).has(moveDetail.activeBatch.items[0].id));
  assert.ok(albums.get(b).has(moveDetail.activeBatch.items[1].id));

  // Unlink batch execution: removes from source while preserving in target, then reaches empty fix state
  const unlinkDetail = await api('/people/status?view=fix');
  assert.equal(unlinkDetail.activeBatch.action, 'unlink');
  const unlinkRes = await request('batch-decide', {
    requestId: 'req-fix-unlink',
    decisions: [{ ticket: unlinkDetail.activeBatch.items[0].ticket, action: 'unlink' }],
  });
  assert.equal(unlinkRes.code, 200);
  assert.equal(unlinkRes.applied, 1);
  assert.ok(albums.get(a).has(fixUnlink1) && !albums.get(b).has(fixUnlink1));
  assert.equal((await api('/people/status?view=fix')).activeBatch, null);

  // Ambiguous write fail-closed: DELETE fails after PUT succeeded on a new move item -> job transitions to error (forces rescan)
  const ambigMove = randomUUID();
  albums.get(b).add(ambigMove);
  photos = [ambigMove, right];
  assert.equal((await request('scan', { rev: batchRev })).code, 200);
  let ambigStatus = null;
  for (let i = 0; i < 100; i++) {
    const s = await api('/people/status?view=fix');
    if (s.state !== 'scanning') { ambigStatus = s; break; }
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(ambigStatus?.state, 'ready');
  assert.equal(ambigStatus.activeBatch.action, 'move');
  failDelete = true;
  const ambigRes = await request('batch-decide', {
    requestId: 'req-ambig-delete',
    decisions: [{ ticket: ambigStatus.activeBatch.items[0].ticket, action: 'move' }],
  });
  failDelete = false;
  assert.equal(ambigRes.code, 502);
  assert.ok(albums.get(a).has(ambigMove), 'Target album must retain photo after PUT when DELETE fails');
  assert.ok(albums.get(b).has(ambigMove), 'Source album must retain photo when DELETE failed');
  const afterAmbig = await api('/people/status?view=fix');
  assert.equal(afterAmbig.state, 'error', 'Ambiguous write after PUT+failed DELETE must fail closed to error state');

  console.log('PASS 相册复核、纠错、补充/纠错双通道同源互不干扰、停止扫描、批次切分/48旧分页兼容/稳定批次ID/换批保态/防重提交/部分失败重试及写入异常Fail-Closed');
} finally {
  if(release)release();if(ctx)await ctx.stop();upstream.closeAllConnections();upstream.close();
  fs.rmSync(petDir,{recursive:true,force:true});
}
