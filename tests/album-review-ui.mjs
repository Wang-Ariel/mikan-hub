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
  let scan = false, scanMode;
  let fail = false;
  let ready = false;
  let decideDelayMs = 0;
  let failNextTicketOnce = null;
  let dropResponseOnce = false;
  let failNextStatusOnce = false;
  let autoInfo = null;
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
      ...(autoInfo ? { auto: autoInfo } : {}),
    };
  }

  await page.route('**/api/family/photos/album-review**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const send = (json, status = 200) => route.fulfill({ status, json });
    if (fail) return send({ message: '相册未就绪' }, 502);
    if (url.pathname.endsWith('/album-review')) {
      return send({ albums, petReady: ready, pairs: pair ? [pair] : [], pets: pair ? pets : [] });
    }
    if (url.pathname.endsWith('/scan')) {
      scanMode = req.postDataJSON().mode;
      scan = true;
      return send({ ok: true });
    }
    if (url.pathname.endsWith('/status')) {
      if (!scan) return send({ state: 'idle' });
      if (failNextStatusOnce) {
        failNextStatusOnce = false;
        return send({ message: '服务暂不可用' }, 503);
      }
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

  // 宠物识别维护：宠物档案与参考相册。相册与宠物的对应改在各相册的智能规则里设置。
  const pets = [
    { id: 'pet-a', name: '暖阳', refAlbumId: a, refAlbumName: '暖阳', sampleCount: 0, thumbUrl: '' },
    { id: 'pet-b', name: '雪团', refAlbumId: b, refAlbumName: '雪团', sampleCount: 0, thumbUrl: '' },
  ];
  await page.route('**/api/family/photos/pet-profiles**', route => {
    if (fail) return route.fulfill({ status: 502, json: { message: '相册未就绪' } });
    return route.fulfill({ json: { pets: pair ? pets : [], albums, petReady: ready, lane: pair ? { rev: pair.rev, albums: pair.albums } : null } });
  });

  await page.route('**/api/family/photos/assets/**', route =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#e3eddb"/><path d="M20 78V24L44 39Q61 35 75 39L100 24V78Q60 118 20 78Z" fill="#ec9958"/><path d="M36 63h10m24 0h10M53 73h11l-5 6z" stroke="#233635" stroke-width="4" stroke-linecap="round"/></svg>',
    })
  );

  const addCard = page.locator('.photo-rec-section .subject-batch-card[data-subject-lane="pets:add"]');
  const fixCard = page.locator('.photo-rec-section .subject-batch-card[data-subject-lane="pets:fix"]');
  const inCard = (card, name) => card.locator(`[data-action="subject-${name}"]`).first();
  const action = name => page.locator(`[data-action="subject-${name}"]`).first();
  const tiles = card => card.locator('.subject-batch-tile');
  const waitTiles = (lane, n) =>
    page.waitForFunction(
      ([key, count]) => document.querySelectorAll(`.subject-batch-card[data-subject-lane="${key}"] .subject-batch-tile`).length === count,
      [lane, n]
    );
  const openSettings = async () => {
    await page.locator('[data-action="open-photos-settings"]').first().click();
    await page.locator('.subject-settings-card').waitFor();
  };
  const closeSettings = async () => {
    await page.locator('[data-action="close-photos-settings"]').click();
    await page.locator('[data-modal-id="photos-settings"]').waitFor({ state: 'detached' });
  };
  // 刷新会替换整张卡；必须用单次 page.evaluate 在同一次浏览器 JS 执行栈内完成定位与测量，
  // 避免 locator.evaluateAll 两段 CDP 往返间隙内 DOM 被重绘替换导致脱离节点读出全零坐标。
  const columns = lane =>
    page.evaluate(key => {
      const all = [...document.querySelectorAll(`.photo-rec-section .subject-batch-card[data-subject-lane="${key}"] .subject-batch-tile`)];
      if (!all.length) return 0;
      const top = Math.round(all[0].getBoundingClientRect().top);
      return all.filter(t => Math.round(t.getBoundingClientRect().top) === top).length;
    }, lane);
  const checkLayout = async name => {
    const geom = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > innerWidth + 1;
      const clipped = [
        ...document.querySelectorAll(
          '.subject-batch-card button, .subject-batch-card .subject-batch-tile, .subject-dialog button, .subject-dialog select, .subject-dialog input, .subject-settings-card button'
        ),
      ].some(b => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && (r.right > innerWidth + 1 || r.left < -1);
      });
      const tilesClipped = [...document.querySelectorAll('.subject-batch-card')].some(card => {
        const c = card.getBoundingClientRect();
        return [...card.querySelectorAll('.subject-batch-tile')].some(t => {
          const r = t.getBoundingClientRect();
          return r.left < c.left - 1 || r.right > c.right + 1 || Math.abs(r.width - r.height) > 1.5;
        });
      });
      let widthSpread = 0;
      for (const grid of document.querySelectorAll('.subject-batch-actions')) {
        const ws = [...grid.children].map(b => b.getBoundingClientRect().width);
        if (ws.length >= 2) widthSpread = Math.max(widthSpread, Math.max(...ws) - Math.min(...ws));
      }
      return { overflow, clipped, tilesClipped, widthSpread };
    });
    assert.equal(geom.overflow, false, `Horizontal overflow at ${name}`);
    assert.equal(geom.clipped, false, `Clipped control at ${name}`);
    assert.equal(geom.tilesClipped, false, `Clipped or non-square tile at ${name}`);
    assert.ok(geom.widthSpread <= 3.5, `Unequal action button widths (${geom.widthSpread}px) at ${name}`);
    if (process.env.UI_GUARD_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.UI_GUARD_SCREENSHOT_DIR, `subject-${name}.png`) });
    }
  };

  // 1. 首屏不再有独立的「智能补充与纠错」入口；绑定与重扫收在「云相册设置」。
  await page.goto(ctx.baseUrl + '/#tab=photos&sub=explore');
  await page.locator('.photo-ai-search-bar').waitFor();
  assert.equal(await page.locator('.subject-entry-section').count(), 0, '首屏不应出现独立入口区块');
  assert.equal(await page.locator('[data-action="subject-open"]').count(), 0, '首屏不应出现独立入口按钮');
  assert.equal(await page.getByText('智能补充与纠错').count(), 0, '首屏不应出现独立板块标题');

  // 云相册设置只剩「宠物识别维护」：模型未就绪时提示；加载失败可重试；在管理视图里全库重扫。
  await openSettings();
  await page.locator('.subject-settings-card', { hasText: '宠物模型未就绪' }).waitFor();
  assert.doesNotMatch(await page.locator('.subject-settings-card').innerText(), /宠物相册|人物相册|绑定/);
  await page.locator('[data-action="subject-setup-open"][data-kind="pets"]').click();
  await page.locator('.subject-dialog .subject-warning').waitFor();
  assert.equal(await page.locator('.subject-dialog select').count(), 0, '管理视图不出现相册绑定');
  await action('setup-close').click();

  ready = true;
  fail = true;
  await page.locator('[data-action="subject-setup-open"][data-kind="pets"]').click();
  await action('setup-retry').waitFor();
  fail = false;
  // 两本相册已在各自的智能规则里选了暖阳、雪团（服务端通道）。
  pair = { kind: 'pets', albums: [a, b], rev: randomUUID(), watch: [a, b], pets: pets.map(({ id, name }) => ({ id, name })),
    rules: { [a]: { ids: ['pet-a'], multi: 'any', confirm: true }, [b]: { ids: ['pet-b'], multi: 'any', confirm: true } } };
  await action('setup-retry').click();
  await page.locator('.subject-dialog .pet-mgr-row', { hasText: '雪团' }).waitFor();
  await page.locator('.subject-dialog [data-action="subject-scan"][data-kind="pets"]').waitFor();
  await checkLayout('setup');
  await page.locator('.subject-dialog [data-action="subject-scan"][data-kind="pets"]').click();
  await page.waitForFunction(() => !document.querySelector('.subject-dialog [data-action="subject-scan"][disabled]'));
  assert.equal(scan, true, '管理视图里可以全库重扫');
  await action('setup-close').click();
  await page.locator('.subject-dialog').waitFor({ state: 'detached' });
  await page.locator('.subject-settings-card', { hasText: '暖阳 · 雪团 · 已识别' }).waitFor();
  assert.equal(await page.locator('[data-action="subject-scan"][data-kind="pets"]').count(), 1, '二级设置保留重扫');
  await checkLayout('settings');
  await closeSettings();

  // 2. 批次卡片并入主「智能整理建议」：30 张补充 -> 第 1 批 24 张 + 余 6 张；纠错卡同在推荐流。
  await waitTiles('pets:add', 24);
  assert.match(await addCard.innerText(), /加入「暖阳」/);
  assert.match(await addCard.innerText(), /宠物 · 智能补充/);
  assert.match(await addCard.innerText(), /第 1\/2 批 · 另余 6 张/);
  assert.match(await inCard(addCard, 'batch-apply').innerText(), /确认补充/);
  assert.match(await inCard(addCard, 'batch-skip').innerText(), /换一批/);
  await waitTiles('pets:fix', 3);
  assert.match(await fixCard.innerText(), /宠物 · 智能纠错/);
  assert.equal(await columns('pets:add'), 3, '390px 手机 3 列');
  await checkLayout('add-batch');

  // 3. 点选取消误判，「全选」恢复；预览标「都不是」
  await tiles(addCard).nth(0).locator('[data-action="subject-toggle"]').click();
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 23\/24 张 · 保留 1 张/);
  assert.match(await inCard(addCard, 'batch-toggle-all').innerText(), /全选/);
  await inCard(addCard, 'batch-toggle-all').click();
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 24\/24 张/);

  await tiles(addCard).nth(0).locator('[data-action="subject-toggle"]').click();
  await tiles(addCard).nth(1).locator('[data-action="subject-preview"]').click();
  await page.locator('.subject-viewer-wrap').waitFor();
  await page.locator('[data-action="subject-item-state"][data-state="neither"]').click();
  await checkLayout('preview');
  await action('preview-back').click();
  await page.locator('.subject-viewer-wrap').waitFor({ state: 'detached' });
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/);

  // 4. 刷新页面 -> 推荐流直接恢复批次与勾选
  await page.reload();
  await waitTiles('pets:add', 24);
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/);

  // 5. 换一批 -> 第 2 批 6 张；第 2 批部分失败时保留「都不是」与批次
  await inCard(addCard, 'batch-skip').click();
  await waitTiles('pets:add', 6);
  assert.match(await addCard.innerText(), /加入「雪团」/);

  const b2Tile1Ticket = await tiles(addCard).nth(1).locator('[data-action="subject-toggle"]').getAttribute('data-id');
  await tiles(addCard).nth(1).locator('[data-action="subject-preview"]').click();
  await page.locator('[data-action="subject-item-state"][data-state="neither"]').click();
  await action('preview-back').click();
  failNextTicketOnce = b2Tile1Ticket;
  await inCard(addCard, 'batch-apply').click();
  await page.click('#fh-dialog-ok');
  await waitTiles('pets:add', 1);
  assert.match(await addCard.innerText(), /加入「雪团」/);
  assert.match(await addCard.locator('.subject-warning').innerText(), /1 张未完成/);
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 0\/1 张 · 都不是 1 张/);
  assert.match(await inCard(addCard, 'batch-apply').innerText(), /确认反馈/);
  assert.match(await inCard(addCard, 'batch-keep-all').innerText(), /全部保留/);

  // 换批成功但后续状态查询 503 时，必须保持当前批次与「都不是」选择一致，绝不能在旧卡上翻回 add
  failNextStatusOnce = true;
  await inCard(addCard, 'batch-skip').click();
  await addCard.locator('.subject-warning', { hasText: '服务暂不可用' }).waitFor();
  assert.match(await addCard.innerText(), /加入「雪团」/);
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 0\/1 张 · 都不是 1 张/, '换批后状态 503 不得清空当前批次的「都不是」');
  assert.match(await inCard(addCard, 'batch-apply').innerText(), /确认反馈/);
  await inCard(addCard, 'batch-apply').click();
  assert.match(await page.innerText('.fh-dialog-msg'), /均不属于已登记的宠物/, '状态 503 后在旧卡点确认不得翻回加入相册');
  await page.click('#fh-dialog-cancel');

  // 再次换批（状态正常）-> 跳过的批次进队尾，循环回到第 1 批（24 张），且第 1 批原有勾选/都不是选择应完整保留
  await inCard(addCard, 'batch-skip').click();
  await waitTiles('pets:add', 24);
  assert.match(await addCard.innerText(), /已回到第一批|已换一批/);
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/, '换批回到第 1 批必须保留原选择');

  // 6. 确认取消零写入；响应丢失后重试复用同一 requestId（后端幂等）
  const callsBeforeB1 = batchCalls.length;
  await inCard(addCard, 'batch-apply').click();
  assert.match(await page.innerText('.fh-dialog-msg'), /将 22 张照片加入「暖阳」.*1 张保留现状.*1 张标为都不是.*不会删除原件.*共享/);
  await page.click('#fh-dialog-cancel');
  assert.equal(batchCalls.length, callsBeforeB1);
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 22\/24 张 · 保留 1 张 · 都不是 1 张/);

  decideDelayMs = 120;
  dropResponseOnce = true;
  await inCard(addCard, 'batch-apply').click();
  await page.click('#fh-dialog-ok');
  assert.ok(await inCard(addCard, 'batch-apply').isDisabled());
  await addCard.locator('.subject-warning').waitFor();
  decideDelayMs = 0;

  await inCard(addCard, 'batch-apply').click();
  await page.click('#fh-dialog-ok');
  await waitTiles('pets:add', 1);
  assert.match(await addCard.locator('.subject-batch-meta').innerText(), /已选 0\/1 张 · 都不是 1 张/, '第 1 批提交后回到第 2 批失败项，必须保留「都不是」而不是翻回加入');
  assert.match(await inCard(addCard, 'batch-apply').innerText(), /确认反馈/);

  assert.equal(batchCalls.length, callsBeforeB1 + 2);
  const firstTry = batchCalls[callsBeforeB1];
  const retryTry = batchCalls[callsBeforeB1 + 1];
  assert.ok(typeof firstTry.requestId === 'string' && firstTry.requestId.length > 0);
  assert.equal(retryTry.requestId, firstTry.requestId, 'Retry after lost response must reuse requestId for backend idempotency');
  assert.equal(firstTry.decisions.filter(d => d.action === 'add').length, 22);
  assert.equal(firstTry.decisions.filter(d => d.action === 'keep').length, 1);
  assert.equal(firstTry.decisions.filter(d => d.action === 'neither').length, 1);

  // 7. 纠错卡：部分「全部保留」+ 504 响应丢失 + 刷新后保留「保留」意图（不会翻回移动）
  await waitTiles('pets:fix', 3);
  assert.match(await fixCard.innerText(), /移至「雪团」/);
  assert.match(await fixCard.innerText(), /原在「暖阳」/);
  await checkLayout('fix-batch');

  const fixLastTicket = await tiles(fixCard).nth(2).locator('[data-action="subject-toggle"]').getAttribute('data-id');
  failNextTicketOnce = fixLastTicket;
  dropResponseOnce = true;
  await inCard(fixCard, 'batch-keep-all').click();
  await page.click('#fh-dialog-ok');
  await fixCard.locator('.subject-warning').waitFor();
  await page.reload();
  await waitTiles('pets:fix', 1);
  assert.match(await fixCard.locator('.subject-batch-meta').innerText(), /已选 0\/1 张 · 保留 1 张/);
  assert.match(await inCard(fixCard, 'batch-apply').innerText(), /全部保留/);
  assert.match(await inCard(fixCard, 'batch-neither-all').innerText(), /全部都不是/);
  await inCard(fixCard, 'batch-toggle-all').click();
  assert.match(await inCard(fixCard, 'batch-apply').innerText(), /确认纠错/);

  const callsBeforeFix = batchCalls.length;
  await inCard(fixCard, 'batch-apply').click();
  assert.match(await page.innerText('.fh-dialog-title'), /确认纠错/);
  assert.match(await page.innerText('.fh-dialog-msg'), /将 1 张照片先加入「雪团」.*「暖阳」.*不会删除原件.*共享/);
  await page.click('#fh-dialog-ok');
  await fixCard.waitFor({ state: 'detached' });
  assert.equal(batchCalls.length, callsBeforeFix + 1);
  assert.equal(await tiles(addCard).count(), 1, '补充卡仍在推荐流中');

  // 8. 浏览器返回关闭预览，并确认第 2 批失败项经换批 + 刷新后提交仍发出 neither（绝不翻回 add）
  await tiles(addCard).first().locator('[data-action="subject-preview"]').click();
  await page.locator('.subject-viewer-wrap').waitFor();
  await page.goBack();
  await page.locator('.subject-viewer-wrap').waitFor({ state: 'detached' });

  const callsBeforeB2Retry = batchCalls.length;
  await inCard(addCard, 'batch-apply').click();
  assert.match(await page.innerText('.fh-dialog-msg'), /均不属于已登记的宠物/);
  await page.click('#fh-dialog-ok');
  await addCard.waitFor({ state: 'detached' });
  assert.equal(batchCalls.length, callsBeforeB2Retry + 1);
  assert.deepEqual(
    batchCalls[callsBeforeB2Retry].decisions,
    [{ ticket: b2Tile1Ticket, action: 'neither' }],
    '失败项经换批返回并刷新后再次确认，发送给后端的动作必须仍是 neither'
  );

  // 9. 超长相册名（250 字）390px + 二级设置重扫 + Android 返回关闭预览
  albums[0].name = '超长相册名'.repeat(50);
  allItems = makeItems();
  deferred = { add: new Map(), fix: new Map() };
  batchMaps = new Map();
  completedRequests.clear();
  scan = false;
  await openSettings();
  await page.locator('[data-action="subject-scan"][data-kind="pets"]').click();
  await page.waitForFunction(() => !document.querySelector('.subject-settings-card [data-action="subject-setup-open"][disabled]'));
  assert.equal(scan, true, '二级设置的重扫应触发扫描');
  assert.equal(scanMode, 'full');
  assert.equal(await page.locator('[data-action="subject-scan"][data-kind="pets"]').innerText(), '全库重扫');
  await checkLayout('settings-long-390');
  await closeSettings();
  await waitTiles('pets:add', 24);
  await checkLayout('long-390');

  await tiles(addCard).first().locator('[data-action="subject-preview"]').click();
  await page.locator('.subject-viewer-wrap').waitFor();
  await checkLayout('preview-long-390');
  await page.evaluate(() => window.__handleAndroidBack__());
  assert.equal(await page.locator('.subject-viewer-wrap').count(), 0);
  assert.equal(await addCard.count(), 1);

  // 10. 桌面 1280x800：4 列、零溢出
  albums[0].name = '暖阳';
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('[data-action="photo-recs-refresh"]').first().click();
  await addCard.locator('.subject-batch-title-text', { hasText: '加入「暖阳」' }).waitFor();
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-action="photo-recs-refresh"]');
    return Boolean(btn && !btn.disabled && !btn.classList.contains('is-spinning'));
  });
  assert.equal(await columns('pets:add'), 4, '桌面 4 列');
  await checkLayout('desktop-1280');
  await openSettings();
  await checkLayout('settings-desktop-1280');
  await closeSettings();

  // 识别后自动加入的部分失败必须明确展示，不能静默吞掉。
  autoInfo = { added: 3, failed: 1, message: '1 张未能自动加入，已保留为待确认建议。' };
  await page.locator('[data-action="photo-recs-refresh"]').first().click();
  await addCard.locator('.subject-warning', { hasText: '1 张未能自动加入' }).waitFor();
  assert.match(await addCard.innerText(), /已自动加入 3 张/);
  allItems = allItems.filter((x) => x.from);
  await page.locator('[data-action="photo-recs-refresh"]').first().click();
  const autoOnly = page.locator('.subject-scan-card[data-subject-lane="pets:add"]');
  await autoOnly.locator('.subject-warning', { hasText: '1 张未能自动加入' }).waitFor();
  assert.match(await autoOnly.innerText(), /已自动加入 3 张/);
  autoInfo = null;

  assert.deepEqual(errors, []);
  console.log('PASS 390px/1280px 首屏无独立入口/宠物识别维护与重扫/批次卡并入智能整理建议/勾选纠错/预览标都不是/刷新保态/换一批/防重提交/长名称/返回栈');
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
