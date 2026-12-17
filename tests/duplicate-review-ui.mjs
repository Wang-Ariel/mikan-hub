import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { startFixtureServer } from './fixture-server.mjs';

const { createCanvas } = createRequire(new URL('../family-hub/package.json', import.meta.url))('@napi-rs/canvas');
const endpoint = '/api/family/photos/duplicates';
const action = name => `[data-action="photo-dup-${name}"]`;
const boxes = 'input[type="checkbox"]';
const card = '.photo-dup-card';
const tab = kind => `${action('tab')}[data-kind="${kind}"]`;

// 使用真实应用与 HTTP 接口，只替换本地上游。合成色块无拍摄来源。
function texture(seed, size = 128) {
  const c = createCanvas(size, size).getContext('2d');
  c.scale(size / 128, size / 128);
  for (let i = 0; i < 64; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    c.fillStyle = ['#16354a', '#fdb98d', '#85b6bf', '#fff4c2'][seed >>> 30];
    c.fillRect(i % 8 * 16, (i >> 3) * 16, 16, 16);
  }
  return c.canvas.toBuffer('image/png');
}

async function run(browser, viewport) {
  const textures = new Map(), assets = new Map(), seeds = new Map();
  function source(count, exact) {
    return { duplicateId: randomUUID(), assets: Array.from({ length: count }, (_, index) => {
      const id = randomUUID();
      const asset = { id, ownerId: 'immich-u-1', type: 'IMAGE', deletedAt: null, isTrashed: false,
        width: 600, height: 600, fileSizeInByte: 320000 + index * 1000, isOriginal: index === 1,
        localDateTime: `2026-01-02T09:${String(index).padStart(2, '0')}:00`, checksum: randomUUID() };
      assets.set(id, asset);
      seeds.set(id, exact ? 1 : index + 2);
      textures.set(id, texture(seeds.get(id)));
      return asset;
    }) };
  }
  const sources = [source(4, true), source(25, false)];
  const writes = [], posts = [], errors = [];
  let ctx, context, partial = false, listFailure = false;
  const upstream = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (value, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/api/duplicates') return send(sources, listFailure ? 500 : 200);
    if (url.pathname === '/api/assets' && req.method === 'DELETE') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      writes.push(body);
      const moved = partial ? body.ids.slice(0, 1) : body.ids;
      for (const id of moved) assets.get(id).isTrashed = true;
      if (partial) return send(body.ids.map(id => ({ id, success: moved.includes(id) })), partial);
      res.writeHead(204); return res.end();
    }
    const id = url.pathname.split('/')[3];
    if (assets.has(id)) {
      if (url.pathname === `/api/assets/${id}`) return send(assets.get(id));
      if (url.pathname === `/api/assets/${id}/thumbnail` && ['thumbnail', 'preview'].includes(url.searchParams.get('size'))) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(url.searchParams.get('size') === 'preview' ? texture(seeds.get(id), 600) : textures.get(id));
      }
      errors.push('请求了非缩略图内容');
    }
    if (req.method !== 'GET') errors.push('额外上游写入');
    return send({}, 404);
  });
  await new Promise(resolve => upstream.listen(0, 'localhost', resolve));
  try {
    ctx = await startFixtureServer({ env: { IMMICH_INTERNAL_URL: `http://localhost:${upstream.address().port}` } });
    context = await browser.newContext({ viewport, hasTouch: viewport.width === 390, serviceWorkers: 'block' });
    await context.addCookies([{ name: 'access_token', value: ctx.ownerCookie.split('=')[1], url: ctx.baseUrl }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', () => errors.push('页面脚本异常'));
    page.on('request', request => {
      if (request.url().endsWith('/resolve')) posts.push(request.postDataJSON());
    });
    await page.route('**/*', route => new URL(route.request().url()).origin === ctx.baseUrl ? route.continue() : route.abort());
    const shot = async name => {
      if (process.env.UI_GUARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.UI_GUARD_SCREENSHOT_DIR, `整理-${viewport.width}-${name}.png`) });
    };
    const first = page.locator(card).first();
    const pick = first.locator(boxes);
    const submit = first.locator(action('resolve-selected'));
    const refresh = page.locator(`.photo-album-detail-head ${action('refresh')}`);
    const ready = () => page.waitForSelector(`.photo-album-detail-head ${action('refresh')}:enabled`);
    const selected = async n => assert.equal(await first.locator(`${boxes}:checked`).count(), n);
    const change = kind => page.locator(tab(kind)).click();
    const active = async kind => assert.equal(await page.locator(tab(kind)).getAttribute('aria-selected'), 'true');
    const notice = async text => page.locator('.photo-review-notice').filter({ hasText: text }).first().waitFor();
    const resolveUrl = `**${endpoint}/*/resolve`;
    const url = `${ctx.baseUrl}/#tab=photos&sub=explore&view=duplicates`;
    await page.goto(url);
    await first.waitFor();
    await ready();
    // 切换到缓存推荐只改变默认勾选，按钮集合不变；空选不能被下一次推荐覆盖。
    await change('similar');
    const buttons = () => first.locator('button').evaluateAll(nodes => nodes.map(n => n.dataset.action));
    const beforeVision = await buttons();
    await page.route(`**${endpoint}`, async route => {
      const response = await route.fetch();
      const json = await response.json();
      const group = json.groups.find(g => g.kind === 'similar');
      group.recommendedKeepId = group.assets[0].id;
      group.visionReason = '已调色 · 表情自然';
      await route.fulfill({ response, json });
    }, { times: 1 });
    await refresh.click();
    await ready();
    assert.deepEqual(await buttons(), beforeVision);
    await selected(1);
    assert(await pick.first().isChecked());
    assert.equal(await first.locator('.is-kept .vision-reason').innerText(), '已调色 · 表情自然');
    await shot('调色推荐');
    await pick.first().click();
    await refresh.click();
    await ready();
    await selected(0);
    assert.equal(await first.locator('.vision-reason').count(), 0);
    await first.locator(action('reset-keep')).click();
    for (const [index, kind] of ['exact', 'similar'].entries()) {
      const other = index ? 'exact' : 'similar';
      await change(kind);
      await active(kind);
      await selected(1);
      assert.equal(await first.locator(`${boxes}:checked`).getAttribute('data-asset-id'), sources[index].assets[1].id);
      // 同一批成员推荐变化时，默认值跟随推荐；手动选择即使恰好等于旧推荐也必须保留。
      const recommend = async n => {
        sources[index].assets.forEach((a, i) => { a.isOriginal = i === n; });
        await refresh.click();
        await ready();
      };
      await recommend(2);
      await selected(1);
      assert.equal(await first.locator(`${boxes}:checked`).getAttribute('data-asset-id'), sources[index].assets[2].id);
      const manual = first.locator(`${boxes}[data-asset-id="${sources[index].assets[2].id}"]`);
      await manual.click();
      await manual.click();
      await recommend(1);
      await selected(1);
      assert(await manual.isChecked());
      await first.locator(action('reset-keep')).click();
      await recommend(2);
      assert(await manual.isChecked());
      assert.equal(await first.locator('input[type="radio"]').count(), 0);
      assert.equal(await pick.count(), index ? 9 : 4);
      if (index) assert.match(await first.innerText(), /第 1\/3 批/);
      await first.locator('img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
      await shot(index ? '相似' : '相同');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert((await submit.boundingBox()).y + (await submit.boundingBox()).height < viewport.height - 55);
      // 复用普通照片的全屏框架，列表只限本卡片。全屏里没有绕过整理确认的删除操作。
      const previews = first.locator(action('zoom'));
      const members = await pick.evaluateAll(nodes => nodes.map(n => ({ id: n.dataset.assetId, keep: n.checked })));
      const dialog = page.locator('#photo-lightbox-dialog');
      const slide = async n => {
        assert.equal(await dialog.locator('#photo-lightbox-counter').textContent(), `${n + 1} / ${members.length}`);
        assert.equal(await dialog.locator('#photo-lightbox-date').textContent(), members[n].keep ? '当前保留' : '待回收');
        assert.match(await dialog.locator('#photo-review-info').textContent(), /600×600 · .+ KB/);
        const img = dialog.locator('img.photo-lightbox-media');
        assert.equal(new URL(await img.evaluate(el => el.src)).pathname, `/api/family/photos/assets/${members[n].id}/view`);
        await img.evaluate(el => el.decode());
        assert.equal(await img.evaluate(el => el.naturalWidth), 600);
      };
      await previews.first().click();
      await dialog.waitFor();
      assert.deepEqual(await dialog.boundingBox(), { x: 0, y: 0, ...viewport });
      assert.equal(await dialog.locator('#photo-lightbox-del').count(), 0);
      assert(await dialog.locator('#photo-lightbox-prev').isDisabled());
      await slide(0);
      await page.keyboard.press('ArrowRight');
      await slide(1);
      await page.keyboard.press('ArrowLeft');
      await slide(0);
      await page.click('#photo-lightbox-next');
      await slide(1);
      await page.click('#photo-lightbox-prev');
      if (viewport.width === 390) {
        await page.locator('#photo-lightbox-stage').evaluate(stage => {
          const point = clientX => new Touch({ target: stage, identifier: 1, clientX, clientY: 260 });
          stage.dispatchEvent(new TouchEvent('touchstart', { touches: [point(300)] }));
          stage.dispatchEvent(new TouchEvent('touchend', { changedTouches: [point(100)] }));
        });
        await slide(1);
      }
      await shot(index ? '相似全屏' : '相同全屏');
      await dialog.locator('img.photo-lightbox-media').dblclick();
      await page.locator('#photo-lightbox-dialog.is-zoomed').waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      await previews.last().click();
      await slide(members.length - 1);
      assert(await dialog.locator('#photo-lightbox-next').isDisabled());
      await page.evaluate(() => history.back());
      await dialog.waitFor({ state: 'detached' });
      assert(await previews.last().evaluate(el => document.activeElement === el));
      await active(kind);
      await selected(1);
      const before = posts.length;
      await first.locator(`${boxes}:checked`).click();
      await selected(0);
      await change(other);
      await change(kind);
      await recommend(1);
      await selected(0);
      await refresh.click();
      await ready();
      await selected(0);
      assert(await submit.isEnabled());
      await submit.click();
      await page.waitForSelector('#fh-dialog-cancel');
      await shot(index ? '整批确认' : '整组确认');
      await page.click('#fh-dialog-cancel');
      await selected(0);
      assert.equal(posts.length, before);
      await first.locator(action('reset-keep')).click();
      await selected(1);
      await first.locator(action('keep-all')).click();
      await selected(await pick.count());
      assert(await submit.isDisabled());
      assert.equal(posts.length, before);
      await first.locator(action('keep-all')).click();
      await selected(0);
      await pick.nth(0).click();
      await pick.nth(2).click();
      await selected(2);
      const ids = await pick.evaluateAll(nodes => nodes.map(n => n.dataset.assetId));
      const keep = [ids[0], ids[2]];
      await page.route(resolveUrl, route => route.fulfill({ status: 502, json: {} }), { times: 1 });
      await submit.click();
      await notice('清理未能确认');
      await ready();
      await selected(2);
      // 旧版本冲突不得重放；切换标签不能让迟到结果覆盖当前标签。
      await page.route(resolveUrl, route => route.fulfill({ status: 409, json: {} }), { times: 1 });
      await submit.click();
      await notice('分组已变化');
      await ready();
      await selected(2);
      assert.equal(posts.length, before + 2);
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route(resolveUrl, async route => { await gate; await route.continue(); }, { times: 1 });
      const started = page.waitForRequest(resolveUrl);
      await submit.evaluate(btn => { btn.click(); btn.click(); });
      await started;
      await change(other);
      release();
      await ready();
      await active(other);
      assert.equal(posts.length, before + 3);
      assert.equal(posts.at(-1).kind, kind);
      assert.deepEqual(posts.at(-1).keepIds, keep);
      assert.deepEqual(writes.at(-1), { ids: ids.filter(id => !keep.includes(id)), force: false });
      await change(kind);
      await first.waitFor();
      await page.route(resolveUrl, route => route.fulfill({ status: 502, json: {} }), { times: 1 });
      await first.locator(action('ignore')).click();
      await notice('忽略失败');
      await ready();
      assert.equal(posts.at(-1).action, 'ignore');
      const toRemove = await pick.evaluateAll(nodes => nodes.map(n => n.dataset.assetId));
      await first.locator(`${boxes}:checked`).click();
      await selected(0);
      await submit.click();
      await page.click('#fh-dialog-ok');
      await ready();
      assert.deepEqual(posts.at(-1).keepIds, []);
      assert.equal(posts.at(-1).action, 'cleanup');
      assert.deepEqual(writes.at(-1), { ids: toRemove, force: false });
      assert.equal(await page.locator(`[data-asset-id="${toRemove[0]}"]`).count(), 0);
    }
    partial = 207;
    await submit.click();
    await notice('部分处理完成');
    await ready();
    assert.equal(writes.length, 5);
    await first.locator(action('ignore')).click();
    await ready();
    assert.equal(await page.locator(card).count(), 0);
    await refresh.click();
    await ready();
    assert.equal(await page.locator(card).count(), 0);
    assert.equal(writes.length, 5);
    listFailure = true;
    await refresh.click();
    await notice('整理失败');
    assert.equal(await page.locator('.photo-state-box').count(), 0);
    listFailure = false;
    await page.getByText('重新加载', { exact: true }).click();
    await page.locator('.photo-state-box').waitFor();
    const added = source(3, true);
    sources.push(added);
    await refresh.click();
    await ready();
    await change('exact');
    await first.locator(action('ignore')).click();
    await ready();
    await page.reload();
    await ready();
    assert.equal(await page.locator(card).count(), 0);
    assert.equal(writes.length, 5);
    // 旧接口遇到 HTTP 成功但逐项失败时，不能清除上游标记或宣称全部完成。
    const legacyView = await context.request.get(`${ctx.baseUrl}${endpoint}`);
    assert.equal(legacyView.status(), 200);
    const shown = (await legacyView.json()).groups.find(g => g.duplicateId === added.duplicateId);
    assert.deepEqual(shown.assets.map(a => a.id).sort(), added.assets.map(a => a.id).sort());
    partial = 200;
    const legacy = await context.request.post(`${ctx.baseUrl}${endpoint}/${added.duplicateId}/resolve`, {
      data: { action: 'keep_selected', keepIds: [] },
    });
    assert.equal(legacy.status(), 502);
    const result = await legacy.json();
    assert.equal(result.partial, true);
    assert.equal(result.trashedCount, 1);
    assert.deepEqual(writes.at(-1), { ids: added.assets.map(a => a.id), force: false });
    partial = false;
    // 大组全选后仅取消跨字节边界的两项，点击顺序不影响版本内的成员顺序。
    const many = source(66, true);
    sources.splice(0, sources.length, many);
    await refresh.click();
    await ready();
    await change('exact');
    await first.locator(action('keep-all')).click();
    await selected(66);
    assert(await submit.isDisabled());
    const order = await pick.evaluateAll(nodes => nodes.map(n => n.dataset.assetId));
    await pick.nth(8).click();
    await pick.nth(7).click();
    await selected(64);
    await submit.click();
    await ready();
    assert.equal(posts.at(-1).keepBits, '7ffe' + 'ff'.repeat(6) + '03');
    assert(!Object.hasOwn(posts.at(-1), 'keepIds'));
    assert.equal(writes.length, 7);
    assert.deepEqual(writes.at(-1), { ids: order.slice(7, 9), force: false });
    // 两个方向都走真实 V2 服务。每组来自不同源，写入导致账号媒体版本轮转。
    const batch = page.locator(action('batch'));
    const stats = page.locator('.photo-review-batch > span');
    const rows = page.locator(card);
    const memberIds = row => row.locator(boxes).evaluateAll(nodes => nodes.map(n => n.dataset.assetId));
    const untouched = ids => assert(ids.every(id => !assets.get(id).isTrashed));
    for (const kind of ['exact', 'similar']) {
      const other = source(3, kind !== 'exact');
      sources.splice(0, sources.length, other, ...Array.from({ length: 5 }, () => source(3, kind === 'exact')));
      await refresh.click();
      await ready();
      await change(kind);
      assert.equal(await rows.count(), 5);
      const ids = await Promise.all((await rows.all()).map(memberIds));
      const before = posts.length, removed = writes.length;
      assert.equal(await stats.innerText(), '5 组 · 移入回收站 10 张');
      assert.equal(await batch.getAttribute('data-kind'), kind);
      assert.equal((await batch.boundingBox()).height, 36);
      assert(await page.evaluate(() => {
        const bar = document.querySelector('.photo-review-batch');
        const [label, btn] = [...bar.children].map(el => el.getBoundingClientRect());
        return document.documentElement.scrollWidth <= innerWidth && bar.scrollWidth <= bar.clientWidth &&
          label.right < btn.left && btn.right <= innerWidth && Math.abs(label.top + label.height / 2 - btn.top - 18) < 1;
      }));
      await rows.nth(0).locator(action('keep-all')).click();
      await rows.nth(2).locator(`${boxes}:checked`).click();
      await rows.nth(3).locator(`${boxes}:not(:checked)`).first().click();
      const keep = await rows.nth(3).locator(`${boxes}:checked`).evaluateAll(nodes => nodes.map(n => n.dataset.assetId));
      await change(kind === 'exact' ? 'similar' : 'exact');
      assert.equal(await stats.innerText(), '1 组 · 移入回收站 2 张');
      await change(kind);
      assert.equal(await stats.innerText(), '4 组 · 移入回收站 8 张');
      await batch.click();
      const confirmation = page.locator('.fh-dialog-card');
      assert.match(await confirmation.innerText(), kind === 'exact' ? /相同照片/ : /相似照片/);
      assert.match(await confirmation.innerText(), /4 组.*8 张.*预计释放空间：2\.4 MB/);
      assert.equal(await confirmation.locator('.fh-dialog-warning').innerText(), '含 1 组全部回收');
      await shot('批量确认');
      await page.click('#fh-dialog-cancel');
      await ready();
      assert.equal(posts.length, before);
      await batch.click();
      // 第一笔因实时指纹版本变化真实返回 409；后续成功后再变更最后一组，不能套用新版本误删。
      assets.get(ids[1][0]).checksum = randomUUID();
      const conflict = page.waitForResponse(r => r.url().endsWith('/resolve') && r.status() === 409);
      await page.route(resolveUrl, async route => {
        if (route.request().postDataJSON().keepIds.length === 0) assets.get(ids[4][0]).checksum = randomUUID();
        await route.continue();
      }, { times: 2 });
      await page.click('#fh-dialog-ok');
      await conflict;
      await ready();
      await notice('已清理 2 组，移入回收站 4 张，跳过 2 组');
      assert.equal(posts.length, before + 3);
      assert(posts.slice(before).every(body => body.kind === kind && body.action === 'cleanup' && body.version));
      assert.deepEqual(writes.slice(removed), [
        { ids: ids[2], force: false }, { ids: ids[3].filter(id => !keep.includes(id)), force: false },
      ]);
      untouched([...ids[0], ...ids[1], ...keep, ...ids[4], ...other.assets.map(a => a.id)]);
      // 仅保留另一类的唯一一组，清理入口必须禁用。
      await change(kind === 'exact' ? 'similar' : 'exact');
      await first.locator(action('keep-all')).click();
      assert(await batch.isDisabled());
      assert.equal(await stats.innerText(), '0 组 · 移入回收站 0 张');
      await change(kind);
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route(resolveUrl, async route => { await gate; await route.continue(); }, { times: 1 });
      const started = page.waitForRequest(resolveUrl);
      await batch.click();
      await page.click('#fh-dialog-ok');
      await started;
      try {
        assert.match(await stats.innerText(), /正在清理 1 \/ 3 组/);
        assert(await page.locator(tab('exact')).isDisabled() && await page.locator(tab('similar')).isDisabled());
        await shot('批量进度');
        await page.click(action('stop'));
      } finally { release(); }
      await ready();
      await notice('已清理 1 组，移入回收站 2 张，跳过 2 组（已停止）');
      assert.equal(posts.length, before + 4);
      assert.equal(writes.length, removed + 3);
      untouched([...ids[0], ...other.assets.map(a => a.id)]);
      // 余下两组无冲突，跨版本逐组成功；全选保留的组始终不提交。
      await batch.click();
      await page.click('#fh-dialog-ok');
      await ready();
      await notice('已清理 2 组，移入回收站 3 张，跳过 0 组');
      assert.equal(posts.length, before + 6);
      assert.equal(writes.length, removed + 5);
      assert(await batch.isDisabled());
      untouched([...ids[0], ...other.assets.map(a => a.id)]);
    }
    // 同一 Immich 来源拆出 3 组独立相同照片：清理第 1 组后，未变的第 2 组继续清理，指纹变化的第 3 组必须跳过。
    {
      const mkPair = seed => Array.from({ length: 2 }, (_, index) => {
        const id = randomUUID();
        const asset = { id, ownerId: 'immich-u-1', type: 'IMAGE', isTrashed: false, deletedAt: null,
          width: 600, height: 600, fileSizeInByte: 320000 + index * 1000, isOriginal: index === 1,
          localDateTime: `2026-01-03T09:${String(index).padStart(2, '0')}:00`, checksum: randomUUID() };
        assets.set(id, asset);
        seeds.set(id, seed);
        textures.set(id, texture(seed));
        return asset;
      });
      sources.splice(0, sources.length, { duplicateId: randomUUID(), assets: [...mkPair(21), ...mkPair(22), ...mkPair(23)] });
      await refresh.click();
      await ready();
      await change('exact');
      assert.equal(await rows.count(), 3);
      const sameSrcIds = await Promise.all((await rows.all()).map(memberIds));
      const beforeSameSrc = posts.length, removedSameSrc = writes.length;
      await page.route(resolveUrl, async route => {
        const response = await route.fetch();
        assets.get(sameSrcIds[2][0]).checksum = randomUUID();
        await route.fulfill({ response });
      }, { times: 1 });
      await batch.click();
      await page.click('#fh-dialog-ok');
      await ready();
      await notice('已清理 2 组，移入回收站 2 张，跳过 1 组');
      assert.equal(posts.length, beforeSameSrc + 2);
      assert.equal(writes.length, removedSameSrc + 2);
      untouched(sameSrcIds[2]);
    }
    // 同一页面回到普通照片流，不能残留整理组的列表、状态或受限操作栏。
    const items = source(2, true).assets.map(({ id }) => ({ id, type: 'IMAGE', bucket: '2026-01-01',
      thumbUrl: `/api/family/photos/assets/${id}/thumbnail`, viewUrl: `/api/family/photos/assets/${id}/view?type=image`,
      downloadUrl: `/api/family/photos/assets/${id}/download?type=image` }));
    await page.route('**/api/family/photos/timeline*', route => route.fulfill({ json: { connected: true, items,
      loadedBuckets: ['2026-01-01'], buckets: ['2026-01-01'], totalCount: 2, hasMore: false, nextBucket: null, nextOffset: 0 } }));
    await page.click(action('back'));
    await page.click('.photos-subnav-btn[data-sub="timeline"]');
    await page.click('.photo-tile[data-idx="0"]');
    await page.locator('#photo-lightbox-del').waitFor();
    assert.equal(await page.locator('#photo-review-info').count(), 0);
    await page.click('#photo-lightbox-next');
    assert.equal(await page.locator('#photo-lightbox-counter').textContent(), '2 / 2');
    await page.click('[data-action="photo-lightbox-close"]');
    await page.locator('#photo-lightbox-dialog').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log(`[PASS] ${viewport.width}×${viewport.height} 双标签自由选择、批量隔离、冲突、停止、全屏与普通照片流`);
  } finally {
    await context?.close();
    await ctx?.stop();
    upstream.close();
  }
}

const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
try {
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) await run(browser, viewport);
} finally {
  await browser.close();
}
