// 390px：家庭共享建议卡（加入已有相册 / 仅可查看提示）、共享人物名称、家人共享宠物相册（设置入口 + 推荐流批次卡）。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { chromium } from 'playwright';
import { startFixtureServer } from './fixture-server.mjs';

const ctx = await startFixtureServer();
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addCookies([{ name: 'access_token', value: ctx.ownerCookie.replace('access_token=', ''), url: ctx.baseUrl }]);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const [tripAlbum, viewAlbum, petA, petB, personA, personB, asset] = Array.from({ length: 7 }, () => randomUUID());
  const long = '超长的共享旅行相册名称'.repeat(12);
  const item = (id) => ({ id, type: 'IMAGE', fileCreatedAt: '2026-10-06T08:00:00.000Z', thumbUrl: `/api/family/photos/assets/${id}/thumbnail`, viewUrl: `/api/family/photos/assets/${id}/view?type=image` });
  const ids = Array.from({ length: 6 }, () => randomUUID());
  const recs = {
    ready: true, complete: true, autoAdded: [], rules: {}, managedAlbums: [],
    addToExisting: [{ albumId: tripAlbum, albumName: long, reason: '同一行程（2026-10-06 ~ 10-08 · City W）', effectiveMode: 'trip', source: 'trip',
      isOwned: false, shared: true, ownerName: 'Account A', count: ids.length, assetIds: ids, previews: ids.slice(0, 4).map(item), items: ids.map(item) }],
    createNew: [{ clusterKey: '2026-07-10..2026-07-11', title: 'City V · 2026-07-10 ~ 07-11', startDate: '2026-07-10', endDate: '2026-07-11',
      count: 2, assetIds: ids.slice(0, 2), previews: ids.slice(0, 2).map(item), items: ids.slice(0, 2).map(item),
      existingAlbum: { id: viewAlbum, name: long, ownerName: 'Account A', canAdd: false } }],
  };
  let addCalls = 0;
  await page.route('**/api/family/photos/recommendations**', (route) => route.fulfill({ json: recs }));
  await page.route(`**/api/family/photos/albums/${tripAlbum}/assets`, (route) => {
    addCalls++;
    return route.fulfill({ status: 403, json: { statusCode: 403, error: 'album_add_forbidden', message: '没有向该共享相册添加照片的权限，请让相册所有者开启编辑权限' } });
  });
  const sharedPeopleJson = { ready: true, complete: true,
    identities: [{ key: 'k1', name: 'User A', count: 3, thumbUrl: `/api/family/photos/assets/${asset}/thumbnail` }],
    mapping: { [personA]: { name: 'User A', key: 'k1' } } };
  // race 模式：第一次请求被挂起（稍后返回旧的映射），第二次立即返回「共享范围已变化」。
  const race = { on: false, calls: 0, arrived: null, release: null };
  await page.route('**/api/family/photos/people/shared**', async (route) => {
    if (!race.on) return route.fulfill({ json: sharedPeopleJson });
    race.calls++;
    if (race.calls === 1) {
      race.arrived();
      await new Promise((res) => { race.release = res; });
      return route.fulfill({ json: sharedPeopleJson });
    }
    return route.fulfill({ status: 409, json: { statusCode: 409, error: 'shared_scope_changed', message: '共享范围已变化，请重试' } });
  });
  await page.route('**/api/family/photos/people?**', (route) => route.fulfill({ json: { ready: true, total: 2, people: [
    { id: personA, name: '', isHidden: false, thumbUrl: `/api/family/photos/people/${personA}/thumbnail` },
    { id: personB, name: '', isHidden: false, thumbUrl: `/api/family/photos/people/${personB}/thumbnail` },
  ] } }));
  await page.route('**/api/family/photos/people', (route) => route.fulfill({ json: { ready: true, total: 2, people: [
    { id: personA, name: '', isHidden: false, thumbUrl: `/api/family/photos/people/${personA}/thumbnail` },
    { id: personB, name: '', isHidden: false, thumbUrl: `/api/family/photos/people/${personB}/thumbnail` },
  ] } }));
  let renamed = null;
  await page.route(`**/api/family/photos/people/${personA}`, (route) => {
    renamed = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true, id: personA, name: renamed.name } });
  });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#e3eddb"/></svg>';
  await page.route('**/api/family/photos/assets/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
  await page.route('**/api/family/photos/people/*/thumbnail**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
  const shared = { source: 'immich-u-9', rev: randomUUID(), albums: [{ id: petA, name: 'Pet A', canAdd: true, count: 20, shared: true }, { id: petB, name: long, canAdd: true, count: 20, shared: true }] };
  // 另一位家人只共享了一本（另一本未共享，不会出现在数据里）
  const singleShared = { source: 'immich-u-8', rev: randomUUID(), albums: [{ id: randomUUID(), name: 'Pet C', canAdd: true, count: 20, shared: true }] };
  const viewer = { source: 'immich-u-7', rev: randomUUID(), albums: [{ id: randomUUID(), name: 'Shared Pet Album', canAdd: false }] };
  let familyScan = null, autoScans = 0, scanning = false, bindingToken = 'bind-1';
  let scanError;
  const autoRequests = [];
  const forceMode = () => autoScans === 1 ? 'full' : 'incremental';
  await page.route('**/api/family/photos/album-review**', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith('/album-review')) {
      if (url.searchParams.get('auto') === '1') {
        const force = url.searchParams.get('force') === '1';
        autoRequests.push(force);
        if (!autoScans || force) { autoScans++; scanning = true; }
      }
      return route.fulfill({ json: { albums: [], pairs: [], petReady: true, binding: bindingToken, shared: [shared, singleShared, viewer] } });
    }
    if (url.pathname.endsWith('/family/scan')) { familyScan = req.postDataJSON(); return route.fulfill({ json: { ok: true } }); }
    if (url.pathname.endsWith('/family/status')) {
      const source = url.searchParams.get('source');
      assert.notEqual(source, viewer.source, '不为只读家人创建推荐通道');
      if (source === singleShared.source) return route.fulfill({ json: { state: 'ready', source, jobId: 'empty', scannedAt: Date.now(), counts: { add: 0, fix: 0 }, albums: singleShared.albums, items: [] } });
      assert.equal(source, shared.source);
      if (scanError !== undefined) return route.fulfill({ json: { state: 'error', source, message: scanError } });
      if (scanning) return route.fulfill({ json: { state: 'scanning', mode: forceMode(), previewIds: autoScans === 1 ? [asset] : [], source, total: 20, processed: 5 } });
      if (!autoScans && !familyScan) return route.fulfill({ json: { state: 'idle' } });
      const items = [{ id: asset, ticket: 'family-ticket-1', to: petB, from: null, inTarget: false, inOther: false, action: 'add', date: '2026-05-03' }];
      const activeBatch = { id: 'family-batch-1', action: 'add', to: petB, from: null, inTarget: false, count: 1, startDate: '2026-05-03', endDate: '2026-05-03', deferred: false, previewIds: [asset], items };
      return route.fulfill({ json: { state: 'ready', jobId: `family-job-${autoScans}`, scannedAt: Date.now(), source: shared.source, rev: shared.rev, counts: { add: 1, fix: 0 }, albums: shared.albums,
        offset: 0, more: false, batchSize: 24, batchIndex: 0, totalBatches: 1, remainingBatches: 0, remainingItems: 1, otherBatchItems: 0,
        batches: [{ ...activeBatch, items: undefined }], activeBatch, items } });
    }
    return route.abort();
  });

  const geometry = async (name) => {
    const bad = await page.evaluate(() => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth + 1) out.push('page overflow');
      for (const el of document.querySelectorAll('.photo-rec-card button, .subject-dialog button, .subject-settings-card button, .photo-person-card')) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > innerWidth + 1 || r.left < -1)) out.push(el.className);
      }
      return out;
    });
    assert.deepEqual(bad, [], `${name}: 横向溢出`);
    if (process.env.UI_GUARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.UI_GUARD_SCREENSHOT_DIR, `shared-${name}.png`), fullPage: true });
  };

  await page.goto(`${ctx.baseUrl}/#tab=photos&sub=explore`);
  const progress = page.locator('.subject-scan-card[data-subject-lane="family:add"]');
  const familyCard = page.locator('.photo-rec-section .subject-batch-card[data-subject-lane="family:add"]');
  await progress.waitFor();
  assert.match(await progress.innerText(), /5 \/ 20/);
  assert.match(await progress.innerText(), /全库识别中/);
  assert.equal(await progress.locator('img').count(), 1);
  assert.equal(await progress.locator('button').count(), 0);
  await geometry('auto-progress');
  scanning = false;
  await familyCard.waitFor();
  assert.equal(familyScan, null, '首次打开不需要设置页或手动扫描');
  assert.equal(await page.locator('.subject-batch-card').count(), 1, '零候选和 viewer 静默');
  await page.reload();
  await familyCard.waitFor();
  assert.equal(autoScans, 1, '重新打开探索不强刷');
  assert.ok(autoRequests.length >= 2 && autoRequests.every(x => !x));
  await page.locator('[data-action="photo-recs-refresh"]').first().click();
  await progress.waitFor();
  assert.equal(autoScans, 2);
  assert.equal(autoRequests.at(-1), true, '刷新建议跳过节流');
  assert.match(await progress.innerText(), /增量识别中/);
  scanning = false;
  await familyCard.waitFor();
  const tripCard = page.locator(`[data-rec-album="${tripAlbum}"]`);
  await tripCard.waitFor();
  assert.equal((await tripCard.locator('[data-action="photo-rec-accept-existing"]').innerText()).trim(), '加入已有相册');
  assert.match(await tripCard.innerText(), /Account A共享的相册/);
  assert.equal(await tripCard.locator('[data-action="photo-open-smart-rule"]').count(), 0, '他人相册不显示智能规则');
  const viewCard = page.locator('[data-rec-cluster="2026-07-10..2026-07-11"]');
  assert.match(await viewCard.innerText(), /你只能查看/);
  assert.equal((await viewCard.locator('[data-action="photo-rec-create-new"]').innerText()).trim(), '一键建相册');
  await page.getByText('家人共享的人物 (1)').waitFor();
  const mappedName = page.locator(`[data-action="photo-rename-person"][data-person-id="${personA}"]`);
  assert.equal((await mappedName.innerText()).trim(), 'User A');
  assert.equal((await page.locator(`[data-action="photo-rename-person"][data-person-id="${personB}"]`).innerText()).trim(), '待命名');
  await geometry('explore');

  await tripCard.locator('[data-action="photo-rec-accept-existing"]').click();
  await page.getByText('没有向该共享相册添加照片的权限').first().waitFor();
  assert.equal(addCalls, 1);
  assert.equal(await tripCard.count(), 1, '加入失败时保留建议卡');

  await mappedName.click();
  await page.locator('.fh-dialog-title', { hasText: '保存共享名称' }).waitFor();
  await page.click('#fh-dialog-ok');
  for (let i = 0; i < 50 && !renamed; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(renamed, { name: 'User A' }, '确认后才写入本人的人物名称');

  // 家人共享的宠物相册：识别入口在「云相册设置」，成员不能改共享设置；结果并入「智能整理建议」，只有补充没有纠错。
  assert.equal(await page.locator('[data-action="subject-open"]').count(), 0, '首屏没有独立的整理入口');
  await page.locator('[data-action="open-photos-settings"]').first().click();
  await page.locator('.subject-settings-card', { hasText: '家人共享宠物' }).waitFor();
  assert.equal(await page.locator('[data-action="subject-family-scan"]').count(), 2, '单本共享的宠物相册同样可用');
  assert.equal(await page.locator('.subject-settings-row', { hasText: '家人共享宠物' }).locator('[data-action="subject-setup-open"]').count(), 0, '成员不能修改共享设置');
  assert.match(await page.locator('.subject-settings-row', { hasText: '家人共享宠物' }).first().innerText(), /Pet A · 超长/, '显示共享相册名称');
  await page.locator('.subject-sync-note', { hasText: '已自动同步 · 上次扫描' }).first().waitFor();
  await page.locator('.subject-sync-note', { hasText: '仅查看权限' }).waitFor();
  await page.locator('.subject-settings-card').scrollIntoViewIfNeeded();
  await geometry('pets-shared');
  await page.locator(`[data-action="subject-family-scan"][data-source="${shared.source}"]`).click();
  for (let i = 0; i < 100 && !familyScan; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(familyScan, { rev: shared.rev, source: shared.source, mode: 'full' });
  await page.locator('[data-action="close-photos-settings"]').click();
  await familyCard.waitFor();
  assert.match(await familyCard.innerText(), /加入「超长/, '批次卡片显示加入的共享相册');
  assert.match(await familyCard.innerText(), /家人共享宠物 · 智能补充/);
  assert.equal(await page.locator('[data-subject-lane="family:fix"]').count(), 0, '共享宠物不显示纠错');
  await geometry('pets-family');
  await familyCard.locator('[data-action="subject-preview"]').first().click();
  await page.locator('.subject-viewer-wrap').waitFor();
  assert.equal(await page.locator('[data-action="subject-item-state"][data-state="neither"]').count(), 1, '共享宠物可标「都不是」');
  await page.locator('[data-action="subject-item-state"][data-state="neither"]').click();
  const draftState = await page.evaluate(() => JSON.parse(sessionStorage.getItem('family_hub_subject_review_v2') || '{}'));
  const draftKeys = Object.keys(draftState);
  assert.ok(draftKeys.length >= 1 && draftKeys.every((k) => k.includes('bind-1')), '草稿键按账号和绑定隔离');
  const sharedDraftKey = draftKeys.find((k) => k.includes('immich-u-9'));
  assert.ok(sharedDraftKey, '来源 immich-u-9 拥有独立草稿键');
  assert.equal(draftState[sharedDraftKey].overrides['family-ticket-1'], 'neither', '单来源草稿独立落盘');
  assert.ok(draftKeys.filter((k) => k.includes('immich-u-8')).every((k) => !draftState[k].overrides['family-ticket-1']), '不串写到另一位家人的草稿');
  await page.evaluate(() => window.__handleAndroidBack__());
  assert.equal(await page.locator('.subject-dialog').count(), 0);
  // 切换绑定后重新进入探索，旧绑定草稿不得被恢复
  bindingToken = 'bind-2';
  await page.reload();
  await familyCard.waitFor();
  await familyCard.locator('[data-action="subject-preview"]').first().click();
  await page.locator('.subject-viewer-wrap').waitFor();
  assert.equal(await page.locator('[data-action="subject-item-state"][data-state="neither"].active').count(), 0, '换绑后不恢复旧绑定草稿');
  await page.evaluate(() => window.__handleAndroidBack__());
  assert.equal(await page.locator('.subject-dialog').count(), 0);

  const reason = '宠物模型未就绪，请先安装本机模型';
  for (const message of [reason + '。', reason, reason + '。， ', '']) {
    scanError = message;
    await page.reload();
    const warning = progress.locator('[role="alert"]');
    assert.equal(await warning.innerText(), `${message ? reason : '扫描未完成'}。可在云相册设置中重新扫描。`);
    if (message === reason) await geometry('scan-error');
  }
  scanError = undefined;
  await page.reload();
  await familyCard.waitFor();

  // 请求代次：迟到的旧响应不能覆盖更新的结果；共享范围变化时清空旧的共享名称。
  race.on = true;
  const raceArrived = new Promise((res) => { race.arrived = res; });
  await page.locator('[data-action="photo-explore-refresh"]').click();
  await raceArrived;
  const refreshBtn = page.locator('[data-action="photo-explore-refresh"]');
  for (let i = 0; i < 100 && await refreshBtn.isDisabled(); i++) await new Promise((r) => setTimeout(r, 20));
  await refreshBtn.click();
  for (let i = 0; i < 100 && race.calls < 2; i++) await new Promise((r) => setTimeout(r, 20));
  await page.getByText('家人共享的人物 (1)').waitFor({ state: 'detached' });
  assert.equal((await page.locator(`[data-action="photo-rename-person"][data-person-id="${personA}"]`).innerText()).trim(), '待命名', '共享范围变化后清空旧名称');
  race.release();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await page.locator(`[data-action="photo-rename-person"][data-person-id="${personA}"]`).innerText()).trim(), '待命名', '迟到的旧响应不能覆盖');
  assert.equal(await page.getByText('家人共享的人物 (1)').count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS 390px 共享相册加入/只读提示/失败保留、共享人物名称确认保存与请求代次、家人共享宠物相册设置入口、批次卡并入推荐流与系统返回');
} finally {
  if (browser) await browser.close();
  await ctx.stop();
}
