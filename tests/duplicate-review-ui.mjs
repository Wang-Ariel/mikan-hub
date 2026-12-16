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
function texture(seed) {
  const c = createCanvas(128, 128).getContext('2d');
  for (let i = 0; i < 64; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    c.fillStyle = ['#16354a', '#fdb98d', '#85b6bf', '#fff4c2'][seed >>> 30];
    c.fillRect(i % 8 * 16, (i >> 3) * 16, 16, 16);
  }
  return c.canvas.toBuffer('image/png');
}

async function run(browser, viewport) {
  const textures = new Map(), assets = new Map();
  function source(count, exact) {
    return { duplicateId: randomUUID(), assets: Array.from({ length: count }, (_, index) => {
      const id = randomUUID();
      const asset = { id, ownerId: 'immich-u-1', type: 'IMAGE', deletedAt: null, isTrashed: false,
        width: 600, height: 600, fileSizeInByte: 320000 + index * 1000, isOriginal: index === 1,
        localDateTime: `2026-01-02T09:${String(index).padStart(2, '0')}:00`, checksum: randomUUID() };
      assets.set(id, asset);
      textures.set(id, texture(exact ? 1 : index + 2));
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
      if (url.pathname === `/api/assets/${id}/thumbnail` && url.searchParams.get('size') === 'thumbnail') {
        res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(textures.get(id));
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
      await first.locator(action('zoom')).first().click();
      await first.locator('.is-expanded').waitFor();
      await first.locator(action('zoom')).first().click();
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
    assert.deepEqual(errors, []);
    console.log(`[PASS] ${viewport.width}×${viewport.height} 双标签自由选择、确认、分批回收、忽略、错误及切换`);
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
