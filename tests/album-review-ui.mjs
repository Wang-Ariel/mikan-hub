import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { chromium } from 'playwright';
import { startFixtureServer } from './fixture-server.mjs';
import review from '../family-hub/album-review.js';

const ctx = await startFixtureServer();
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addCookies([{ name: 'access_token', value: ctx.ownerCookie.replace('access_token=', ''), url: ctx.baseUrl }]);
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  const [a, b] = [randomUUID(), randomUUID()];
  const albums = [
    { id: a, name: '暖阳', shared: true },
    { id: b, name: '雪团', shared: false },
  ];
  const jobId = randomUUID();
  const makeItems = () => [
    ...Array.from({ length: 24 }, (_, i) => ({
      id: randomUUID(),
      ticket: randomUUID(),
      to: a,
      from: null,
      inTarget: false,
      inOther: false,
      action: 'add',
      date: `2026-04-${String((i % 15) + 1).padStart(2, '0')}`,
      score: null,
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      id: randomUUID(),
      ticket: randomUUID(),
      to: b,
      from: null,
      inTarget: false,
      inOther: false,
      action: 'add',
      date: `2026-03-${String(i + 10).padStart(2, '0')}`,
      score: null,
    })),
    ...Array.from({ length: 3 }, (_, i) => ({
      id: randomUUID(),
      ticket: randomUUID(),
      to: b,
      from: a,
      inTarget: false,
      inOther: true,
      action: 'move',
      date: `2026-03-0${i + 1}`,
      score: null,
    })),
  ];

  let allItems = makeItems();
  let deferred = { add: new Map(), fix: new Map() };
  let batchMaps = new Map();
  const completedRequests = new Map();
  let deferSeq = 0;
  let pair = null;
  let scan = false;
  let fail = false;
  let ready = false;
  let decideDelayMs = 0;
  let failNextTicketOnce = null;
  let dropResponseOnce = false;
  const batchCalls = [];

  function batchMapFor(view, batchSize) {
    const key = `${view}:${batchSize}`;
    if (!batchMaps.has(key)) batchMaps.set(key, new Map());
    return batchMaps.get(key);
  }

  function buildStatus(view, batchParam, batchSizeParam) {
    const selected = view === 'fix' ? 'fix' : 'add';
    const additions = allItems.filter(x => !x.from);
    const fixes = allItems.filter(x => x.from);
    const list = selected === 'fix' ? fixes : additions;
    const batchSize = Math.min(30, Math.max(1, Number.parseInt(batchSizeParam, 10) || 24));
    const batches = review.buildBatches(list, {
      batchSize,
      deferred: deferred[selected],
      albumOrder: albums.map(x => x.id),
      batchMap: batchMapFor(selected, batchSize),
    });
    const reqIdx = batchParam ? batches.findIndex(x => x.id === batchParam) : -1;
    const batchIndex = reqIdx >= 0 ? reqIdx : 0;
    const activeBatch = batches[batchIndex] || null;
    return {
      state: 'ready',
      jobId,
      counts: { add: additions.length, fix: fixes.length },
      batchSize,
      batchIndex,
      totalBatches: batches.length,
      remainingBatches: Math.max(0, batches.length - 1),
      remainingItems: list.length,
      otherBatchItems: Math.max(0, list.length - (activeBatch ? activeBatch.count : 0)),
      albums,
      batches: batches.map(({ items, ...summary }) => summary),
      activeBatch,
      items: list.slice(0, 48),
      more: list.length > 48,
    };
  }

  await page.route('**/api/family/photos/album-review**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const send = (json, status = 200) => route.fulfill({ status, json });
    if (fail) return send({ message: '相册未就绪' }, 502);
    if (url.pathname.endsWith('/album-review')) {
      return send({ albums, petReady: ready, pairs: pair ? [pair] : [] });
    }
    if (url.pathname.endsWith('/pets')) {
      assert.deepEqual(req.postDataJSON().albums, [a, b]);
      pair = { kind: 'pets', albums: [a, b], people: [], rev: randomUUID() };
      return send({ ok: true, pair });
    }
    if (url.pathname.endsWith('/scan')) {
      scan = true;
      return send({ ok: true });
    }
    if (url.pathname.endsWith('/status')) {
      if (!scan) return send({ state: 'idle' });
      return send(buildStatus(url.searchParams.get('view'), url.searchParams.get('batch'), url.searchParams.get('batchSize')));
    }
    if (url.pathname.endsWith('/batch-skip')) {
      const body = req.postDataJSON();
      const selected = body.view === 'fix' ? 'fix' : 'add';
      const list = selected === 'fix' ? allItems.filter(x => x.from) : allItems.filter(x => !x.from);
      const bMap = batchMapFor(selected, 24);
      const curBatches = review.buildBatches(list, { batchSize: 24, deferred: deferred[selected], albumOrder: albums.map(x => x.id), batchMap: bMap });
      deferred[selected].set(body.batchId, ++deferSeq);
      let cycled = false;
      if (curBatches.every(x => deferred[selected].has(x.id))) {
        cycled = true;
        deferred[selected].clear();
        deferred[selected].set(body.batchId, ++deferSeq);
      }
      const nextBatches = review.buildBatches(list, { batchSize: 24, deferred: deferred[selected], albumOrder: albums.map(x => x.id), batchMap: bMap });
      return send({ ok: true, nextBatchId: nextBatches[0]?.id || null, totalBatches: nextBatches.length, cycled });
    }
    if (url.pathname.endsWith('/batch-decide')) {
      if (decideDelayMs > 0) await new Promise(r => setTimeout(r, decideDelayMs));
      const body = req.postDataJSON();
      batchCalls.push(body);
      if (body.requestId && completedRequests.has(body.requestId)) {
        return send({ ...completedRequests.get(body.requestId), idempotent: true });
      }
      let applied = 0, kept = 0, neither = 0;
      const failedList = [];
      const doneTickets = new Set();
      for (const d of body.decisions) {
        if (failNextTicketOnce && d.ticket === failNextTicketOnce) {
          failedList.push({ ticket: d.ticket, id: allItems.find(x => x.ticket === d.ticket)?.id || '', message: '临时校验失败' });
          continue;
        }
        doneTickets.add(d.ticket);
        if (d.action === 'keep') kept++;
        else if (d.action === 'neither') neither++;
        else applied++;
      }
      failNextTicketOnce = null;
      allItems = allItems.filter(x => !doneTickets.has(x.ticket));
      const payload = {
        ok: true,
        partial: failedList.length > 0,
        applied,
        kept,
        neither,
        retryBatchId: failedList.length > 0 ? body.batchId : null,
        failed: failedList,
        counts: { add: allItems.filter(x => !x.from).length, fix: allItems.filter(x => x.from).length },
      };
      if (body.requestId) completedRequests.set(body.requestId, payload);
      if (dropResponseOnce) {
        dropResponseOnce = false;
        return send({ message: '网关超时' }, 504);
      }
      return send(payload);
    }
    return route.abort();
  });

  await page.route('**/api/family/photos/assets/**', route =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#e3eddb"/><path d="M20 78V24L44 39Q61 35 75 39L100 24V78Q60 118 20 78Z" fill="#ec9958"/><path d="M36 63h10m24 0h10M53 73h11l-5 6z" stroke="#233635" stroke-width="4" stroke-linecap="round"/></svg>',
    })
  );

  const action = name => page.locator(`[data-action="subject-${name}"]`).first();
  const checkLayout = async name => {
    const geom = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > innerWidth + 1;
      const clipped = [...document.querySelectorAll('.subject-dialog button, .subject-dialog select')].some(
        b => b.getBoundingClientRect().right > innerWidth + 1
      );
      const gridBtns = [...document.querySelectorAll('.subject-batch-actions > button')];
      let widthSpread = 0;
      if (gridBtns.length >= 2) {
        const ws = gridBtns.map(b => b.getBoundingClientRect().width);
        widthSpread = Math.max(...ws) - Math.min(...ws);
      }
      const footer = document.querySelector('.subject-dialog-footer');
      const footerOffscreen = footer ? footer.getBoundingClientRect().bottom > innerHeight + 1 : false;
      return { overflow, clipped, widthSpread, footerOffscreen };
    });
    assert.equal(geom.overflow, false, `Horizontal overflow at ${name}`);
    assert.equal(geom.clipped, false, `Clipped control at ${name}`);
    assert.equal(geom.footerOffscreen, false, `Sticky footer offscreen at ${name}`);
    assert.ok(geom.widthSpread <= 3.5, `Unequal action button widths (${geom.widthSpread}px) at ${name}`);
    if (process.env.UI_GUARD_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.UI_GUARD_SCREENSHOT_DIR, `subject-${name}.png`) });
    }
  };

  // 1. Model missing + load failure retry + setup
  await page.goto(ctx.baseUrl + '/#tab=photos&sub=explore');
  await action('open').click();
  await page.locator('.subject-warning').waitFor();
  assert.ok(await action('save').isDisabled());
  await action('close').click();

  ready = true;
  fail = true;
  await action('open').click();
  await action('retry').waitFor();
  fail = false;
  await action('retry').click();
  await page.getByLabel('相册1', { exact: true }).selectOption(a);
  await page.getByLabel('相册2', { exact: true }).selectOption(b);
  await checkLayout('setup');
  await action('save').click();
  await page.click('#fh-dialog-ok');
  await action('scan').click();

  // 2. Multi-batch card verification: 30 add items -> 24 in Batch 1 + 6 remaining in Batch 2
  await action('batch-apply').waitFor();
  assert.equal(await page.locator('.subject-batch-tile').count(), 24);
  assert.match(await page.innerText('.subject-batch-card'), /加入「暖阳」/);
  assert.match(await page.innerText('.subject-batch-card'), /第 1\/2 批 · 另余 6 张/);
  assert.equal(await page.locator('[data-action="subject-batch-select"]').count(), 1);
  await checkLayout('add-batch');

  // 3. Deselect tile #0 (-> keep), verify "全选" restores all 24 (not clears!), then mark tile #0 keep & tile #1 neither
  await page.locator('[data-action="subject-toggle"]').nth(0).click();
  assert.match(await page.innerText('.subject-batch-meta'), /已选 23\/24 张 · 保留 1 张/);
  assert.match(await page.innerText('[data-action="subject-batch-toggle-all"]'), /全选/);
  await action('batch-toggle-all').click();
  assert.match(await page.innerText('.subject-batch-meta'), /已选 24\/24 张/);

  await page.locator('[data-action="subject-toggle"]').nth(0).click();
  await page.locator('[data-action="subject-preview"]').nth(1).click();
  await page.locator('[data-action="subject-item-state"][data-state="neither"]').click();
  await checkLayout('preview');
  await action('preview-back').click();
  assert.match(await page.innerText('.subject-batch-meta'), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/);

  // 4. Refresh page & reopen modal -> state preserved (batch + overrides!)
  await page.reload();
  await action('open').click();
  await action('batch-apply').waitFor();
  assert.match(await page.innerText('.subject-batch-meta'), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/);

  // 5. Skip batch -> switches to Batch 2 (6 items); test partial failure on Batch 2 preserving `neither` choice & batch identity!
  await action('batch-skip').click();
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 6);
  assert.match(await page.innerText('.subject-batch-card'), /加入「雪团」/);
  assert.match(await page.innerText('.subject-queue'), /已跳过/);

  // Mark tile #1 of Batch 2 as `neither` and simulate it failing validation while the other 5 succeed
  const b2Tile1Ticket = await page.locator('[data-action="subject-toggle"]').nth(1).getAttribute('data-id');
  await page.locator('[data-action="subject-preview"]').nth(1).click();
  await page.locator('[data-action="subject-item-state"][data-state="neither"]').click();
  await action('preview-back').click();
  failNextTicketOnce = b2Tile1Ticket;
  await action('batch-apply').click();
  await page.click('#fh-dialog-ok');
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 1);
  // Must stay pinned on Batch 2 (加入「雪团」), NOT jump back to Batch 1, AND keep `都不是` override intact with honest button labels!
  assert.match(await page.innerText('.subject-batch-card'), /加入「雪团」/);
  assert.match(await page.innerText('.subject-warning'), /1 张未完成/);
  assert.match(await page.innerText('.subject-batch-meta'), /已选 0\/1 张 · 都不是 1 张/);
  assert.match(await page.innerText('[data-action="subject-batch-apply"]'), /确认反馈/);
  assert.match(await page.innerText('[data-action="subject-batch-keep-all"]'), /全部保留/);

  // Select Batch 1 from queue strip -> returns to Batch 1 (24 items)
  await page.locator('[data-action="subject-batch-select"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 24);

  // 6. Partial batch confirm: cancel writes 0; lost HTTP response reuses exact same requestId on retry (idempotent!)
  await page.locator('[data-action="subject-toggle"]').nth(0).click();
  await page.locator('[data-action="subject-preview"]').nth(1).click();
  await page.locator('[data-action="subject-item-state"][data-state="neither"]').click();
  await action('preview-back').click();

  const callsBeforeB1 = batchCalls.length;
  await action('batch-apply').click();
  assert.match(await page.innerText('.fh-dialog-msg'), /将 22 张照片加入「暖阳」.*1 张保留现状.*1 张标为都不是.*不会删除原件.*共享/);
  await page.click('#fh-dialog-cancel');
  assert.equal(batchCalls.length, callsBeforeB1);
  assert.match(await page.innerText('.subject-batch-meta'), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/);

  // Simulate server committing Batch 1 then gateway dropping the HTTP response (504)
  decideDelayMs = 120;
  dropResponseOnce = true;
  await action('batch-apply').click();
  await page.click('#fh-dialog-ok');
  assert.ok(await action('batch-apply').isDisabled());
  await page.locator('.subject-warning').waitFor();
  decideDelayMs = 0;

  // Retry same batch -> MUST reuse the EXACT SAME requestId and receive idempotent 200, then advance to remaining 1-item Batch 2
  await action('batch-apply').click();
  await page.click('#fh-dialog-ok');
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 1);

  assert.equal(batchCalls.length, callsBeforeB1 + 2);
  const firstTry = batchCalls[callsBeforeB1];
  const retryTry = batchCalls[callsBeforeB1 + 1];
  assert.ok(typeof firstTry.requestId === 'string' && firstTry.requestId.length > 0);
  assert.equal(retryTry.requestId, firstTry.requestId, 'Retry after lost response must reuse requestId for backend idempotency');
  assert.equal(firstTry.decisions.filter(d => d.action === 'add').length, 22);
  assert.equal(firstTry.decisions.filter(d => d.action === 'keep').length, 1);
  assert.equal(firstTry.decisions.filter(d => d.action === 'neither').length, 1);

  // 7. Fix tab: partial keep-all + lost 504 response + page reload/reopen preserves `keep` intent (never flips to move!)
  await page.click('[data-action="subject-view"][data-view="fix"]');
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 3);
  assert.match(await page.innerText('.subject-batch-card'), /移至「雪团」/);
  assert.match(await page.innerText('.subject-batch-card'), /原在「暖阳」/);
  await checkLayout('fix-batch');

  const fixLastTicket = await page.locator('[data-action="subject-toggle"]').nth(2).getAttribute('data-id');
  failNextTicketOnce = fixLastTicket;
  dropResponseOnce = true;
  await action('batch-keep-all').click();
  await page.click('#fh-dialog-ok');
  await page.locator('.subject-warning').waitFor();
  // Reload page & reopen modal -> must preserve the remaining 1 item's `keep` choice instead of defaulting back to `move`!
  await page.reload();
  await action('open').click();
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 1);
  assert.match(await page.innerText('.subject-batch-meta'), /已选 0\/1 张 · 保留 1 张/);
  assert.match(await page.innerText('[data-action="subject-batch-apply"]'), /全部保留/);
  assert.match(await page.innerText('[data-action="subject-batch-neither-all"]'), /全部都不是/);
  // Toggle all on -> confirm move on that remaining 1 item -> reaches empty state with quick jump to add
  await action('batch-toggle-all').click();
  assert.match(await page.innerText('[data-action="subject-batch-apply"]'), /确认移动/);

  const callsBeforeFix = batchCalls.length;
  await action('batch-apply').click();
  assert.match(await page.innerText('.fh-dialog-msg'), /将 1 张照片先加入「雪团」.*「暖阳」.*不会删除原件.*共享/);
  await page.click('#fh-dialog-ok');
  await page.getByText('本次没有需要纠错的照片').waitFor();
  assert.equal(batchCalls.length, callsBeforeFix + 1);
  // Quick jump button to remaining 1-item add batch
  await page.locator('.subject-empty-box [data-action="subject-view"][data-view="add"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.subject-batch-tile').length === 1);

  // 8. Browser Back closes modal
  await page.goBack();
  await page.locator('.subject-dialog').waitFor({ state: 'hidden' });

  // 9. Extreme long album name (250 chars) at 390px + Android hardware Back (preview -> modal)
  albums[0].name = '超长相册名'.repeat(50);
  allItems = makeItems();
  deferred = { add: new Map(), fix: new Map() };
  batchMaps = new Map();
  completedRequests.clear();
  await action('open').click();
  await action('batch-apply').waitFor();
  await checkLayout('long-390');

  await page.locator('[data-action="subject-preview"]').first().click();
  await page.locator('.subject-viewer-wrap').waitFor();
  // First Android Back closes preview, keeps modal open
  await page.evaluate(() => window.__handleAndroidBack__());
  assert.equal(await page.locator('.subject-viewer-wrap').count(), 0);
  assert.equal(await page.locator('.subject-dialog').count(), 1);
  // Second Android Back closes modal
  await page.evaluate(() => window.__handleAndroidBack__());
  assert.equal(await page.locator('.subject-dialog').count(), 0);

  // 10. Desktop 1280x800 check
  albums[0].name = '暖阳';
  await page.setViewportSize({ width: 1280, height: 800 });
  await action('open').click();
  await action('batch-apply').waitFor();
  await checkLayout('desktop-1280');
  await action('close').click();

  assert.deepEqual(errors, []);
  console.log('PASS 390px/1280px 批次卡片/勾选纠错/预览标都不是/刷新保态/换批/防重提交/空态跳转/长名称/返回栈');
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
