import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { chromium } from 'playwright';
import { startFixtureServer } from './fixture-server.mjs';

const ctx=await startFixtureServer();
let browser;
try {
  browser=await chromium.launch({headless:true, ...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
  const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block'});
  await context.addCookies([{name:'access_token',value:ctx.ownerCookie.replace('access_token=',''),url:ctx.baseUrl}]);
  const page=await context.newPage();page.setDefaultTimeout(5500);
  const errors=[];page.on('pageerror',err=>errors.push(err.message));
  const [a,b,asset,other]=Array.from({length:4},()=>randomUUID());
  const albums=[{id:a,name:'暖阳',shared:true},{id:b,name:'雪团'}];
  const add={id:asset,ticket:randomUUID(),to:a,from:null,inTarget:false,action:'add'};
  const fix={id:other,ticket:randomUUID(),to:b,from:a,inTarget:false,action:'move'};
  let pair=null,scan=false,writes=0,fail=false,ready=false,done=false;
  await page.route('**/api/family/photos/album-review**',async route=>{
    const req=route.request(),url=new URL(req.url());const send=json=>route.fulfill({json});
    if(fail)return route.fulfill({status:502,json:{message:'相册未就绪'}});
    if(url.pathname.endsWith('/album-review'))return send({albums,petReady:ready,pairs:pair?[pair]:[]});
    if(url.pathname.endsWith('/pets')){
      assert.deepEqual(req.postDataJSON().albums,[a,b]);pair={kind:'pets',albums:[a,b],people:[],rev:randomUUID()};return send({ok:true,pair});
    }
    if(url.pathname.endsWith('/scan')){scan=true;return send({ok:true});}
    if(url.pathname.endsWith('/status')){
      if(!scan)return send({state:'idle'});
      return send({state:'ready',counts:{add:1,fix:done?0:1},albums,items:url.searchParams.get('view')==='fix'?(done?[]:[fix]):[add]});
    }
    if(url.pathname.endsWith('/decide')){
      assert.equal(req.postDataJSON().action,'move');assert.equal(req.postDataJSON().ticket,fix.ticket);
      writes++;done=true;return send({ok:true});
    }
    return route.abort();
  });
  await page.route('**/api/family/photos/assets/**',route=>route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#e3eddb"/><path d="M20 78V24L44 39Q61 35 75 39L100 24V78Q60 118 20 78Z" fill="#ec9958"/><path d="M36 63h10m24 0h10M53 73h11l-5 6z" stroke="#233635" stroke-width="4" stroke-linecap="round"/></svg>'}));
  const action=name=>page.locator(`[data-action="subject-${name}"]`).first();
  const shot=async name=>{
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1 && [...document.querySelectorAll('.subject-dialog button,.subject-dialog select')].every(b=>b.getBoundingClientRect().right<=innerWidth+1)));
    if(process.env.UI_GUARD_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.UI_GUARD_SCREENSHOT_DIR,`subject-${name}.png`)});
  };
  await page.goto(ctx.baseUrl+'/#tab=photos&sub=explore');
  await action('open').click();await page.locator('.subject-warning').waitFor();assert.ok(await action('save').isDisabled());
  await action('close').click();ready=true;fail=true;await action('open').click();await action('retry').waitFor();fail=false;
  await action('retry').click();await page.getByLabel('相册1',{exact:true}).selectOption(a);await page.getByLabel('相册2',{exact:true}).selectOption(b);
  await shot('setup');await action('save').click();await page.click('#fh-dialog-ok');await action('scan').click();
  await action('confirm').waitFor();await shot('add');await action('preview').click();await action('preview-back').click();
  await page.click('[data-action="subject-view"][data-view="fix"]');await page.getByText('移动照片',{exact:true}).waitFor();await shot('fix');
  await action('confirm').click();assert.match(await page.innerText('.fh-dialog-msg'),/先加入「雪团」.*「暖阳」.*不会删除原件.*共享/);
  await page.click('#fh-dialog-cancel');assert.equal(writes,0);
  await action('confirm').click();await page.click('#fh-dialog-ok');await page.getByText('本次没有需要纠错的照片').waitFor();assert.equal(writes,1);
  await page.goBack();await page.locator('.subject-dialog').waitFor({state:'hidden'});
  albums[0].name='超长相册名'.repeat(50);done=false;await action('open').click();await action('confirm').waitFor();await shot('long');
  await page.evaluate(()=>window.__handleAndroidBack__());assert.equal(await page.locator('.subject-dialog').count(),0);
  assert.deepEqual(errors,[]);console.log('PASS 390px 入口/模型缺失/加载失败/配置/预览/确认及取消/长名称/浏览器与系统返回');
} finally {if(browser)await browser.close();await ctx.stop();}
