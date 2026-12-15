import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './fixture-server.mjs';
import review from '../family-hub/album-review.js';

const [a,b,pa,pb,missing,wrong,both,right,pair,edge,other,fail,stale] = Array.from({length:13},()=>randomUUID()).sort();
const identity = { id: 'immich-u-1' };
const albums = new Map([[a,new Set([right,both])],[b,new Set([wrong,both,fail,stale])]]);
const face = {imageWidth:100,imageHeight:100,boundingBoxX1:20,boundingBoxX2:60,boundingBoxY1:10,boundingBoxY2:60};
const corner = {...face,boundingBoxX1:1,boundingBoxX2:9,boundingBoxY1:4,boundingBoxY2:10};
const asPerson = (id,box=face)=>({id,faces:[box]});
assert.ok(!review.eligibleFace({people:[asPerson(pa,corner)]},pa));
assert.ok(review.eligibleFace({people:[asPerson(pa,{...corner,boundingBoxX1:44,boundingBoxX2:52,boundingBoxY1:40,boundingBoxY2:46})]},pa));
assert.ok(review.eligibleFace({people:[asPerson(pa,{...face,boundingBoxX1:0,boundingBoxX2:28})]},pa));
const photos=[missing,wrong,both,right,pair,edge,other,fail,stale];
function asset(id) {
  return {id, ownerId:id===other?'not-owner':identity.id,type:'IMAGE',isTrashed:false,
    people:id===pair?[asPerson(pa),asPerson(pb)]:[asPerson(pa,id===edge?corner:face)]};
}
let degraded=false,hold=false,release,failWrite=false;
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
    const id=path.split('/')[3]; const [key]=data.ids;writes.push([req.method,id,key]);
    if (req.method==='PUT' && failWrite) return send([{id:key,success:false}]);
    if (req.method==='PUT') albums.get(id).add(key); else albums.get(id).delete(key);
    return send([{id:key,success:true}]);
  }
  return send({},404);
});
await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
let ctx;
const petDir=fs.mkdtempSync(path.join(os.tmpdir(),'review-test-'));
try {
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
  assert.equal((await (await fetch(ruleUrl,options)).json()).managed,true);
  assert.equal((await fetch(ruleUrl,{...options,method:'PUT',body:JSON.stringify({autoAdd:true})})).status,409);
  const legacy = await fetch(`${ctx.baseUrl}/api/family/photos/recommendations?refresh=1`,options);
  assert.equal(legacy.status,200);
  const snapshot = await legacy.json();
  assert.deepEqual(snapshot.managedAlbums,[a,b]);
  assert.deepEqual(snapshot.addToExisting,[]);
  assert.equal((await api('',null,'GET',ctx.restrictedCookie)).pairs.length,0);
  async function scan() {
    assert.equal((await request('scan',{rev})).code,200);
    for (let i=0;i<100;i++) {
      const s=await status();if(s.state!=='scanning')return s;
      await new Promise(r=>setTimeout(r,25));
    }
    throw Error('scan timed out');
  }
  degraded=true;assert.equal((await scan()).state,'error');degraded=false;
  const first=await scan();assert.equal(first.state,'ready',JSON.stringify(first));
  assert.deepEqual(first.counts,{add:3,fix:4});assert.equal(writes.length,0);
  const fix=await status('fix');const byId=id=>fix.items.find(i=>i.id===id);
  assert.deepEqual(first.items.map(x=>x.id),[missing,pair,pair]);
  assert.ok(first.items.every(x=>!x.from));
  assert.equal((await api('/people/decide',{ticket:byId(wrong).ticket,action:'move'},'POST',ctx.restrictedCookie)).code,409);
  assert.equal((await decide(byId(wrong),'unlink')).code,400);
  assert.equal((await decide(first.items[0],'keep')).code,200);assert.equal(writes.length,0);
  assert.equal((await decide(byId(wrong))).code,200);
  assert.deepEqual(writes,[['PUT',a,wrong],['DELETE',b,wrong]]);
  assert.equal((await decide(byId(wrong))).code,409);
  assert.equal((await decide(byId(both))).code,200);
  assert.deepEqual(writes[2],['DELETE',b,both]);assert.ok(albums.get(a).has(both));
  assert.equal((await decide(first.items[1])).code,200);assert.equal((await decide(first.items[2])).code,200);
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
  fs.writeFileSync(path.join(petDir,'worker.py'),'');
  for (const model of ['dinov2-small','yolov10n']) {
    const dir=path.join(petDir,model,'onnx');
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'model.onnx'),'');
  }
  const ownerSetup=await put(config,'pets');
  const otherSetup=await api('/pets',config,'PUT',ctx.restrictedCookie);
  assert.equal(ownerSetup.code,200);assert.equal(otherSetup.code,200,JSON.stringify(otherSetup));
  const petScan=(setup,cookie)=>api('/pets/scan',{rev:setup.pair.rev},'POST',cookie);
  const petStop=(setup,cookie)=>api('/pets/stop',{rev:setup.pair.rev},'POST',cookie);
  const before=writes.length;
  release=null;hold=true;
  assert.equal((await petScan(ownerSetup)).code,200);
  for(let i=0;i<100 && !release;i++) await new Promise(r=>setTimeout(r,20));
  assert.ok(release);
  assert.equal((await petScan(ownerSetup)).code,200); // same job coalesces
  assert.equal((await petScan(otherSetup,ctx.restrictedCookie)).code,429);
  assert.equal((await petStop(ownerSetup)).code,200);
  hold=false;release();
  assert.equal((await petScan(otherSetup,ctx.restrictedCookie)).code,200);
  assert.equal((await petStop(otherSetup,ctx.restrictedCookie)).code,200);
  assert.equal(writes.length,before);
  console.log('PASS 相册复核、纠错、停止扫描、宠物同账号合并、跨账号 429 及释放');
} finally {
  if(release)release();if(ctx)await ctx.stop();upstream.closeAllConnections();upstream.close();
  fs.rmSync(petDir,{recursive:true,force:true});
}
