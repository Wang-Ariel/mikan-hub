// Gate 4：统一相册智能规则的真实浏览器 E2E（390px 亮/暗 + 1280px）。
// 新建相册默认不开规则；打开后选多只宠物（合照）或多位人物（合集 + 自动加入）；已有相册改规则；
// 云相册设置只剩「宠物识别维护」，不再有相册绑定。截图写到 RULES_UI_SHOT_DIR（默认系统临时目录）。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server.mjs";

const SHOT_DIR = process.env.RULES_UI_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "rules-ui-"));
fs.mkdirSync(SHOT_DIR, { recursive: true });
const OWNER = "immich-u-1";
const OWNER_USER = { user: { id: OWNER, name: "Owner User", email: "owner-photos@example.com" }, role: "owner" };
const album = (name, extra) => ({ id: randomUUID(), albumName: name, description: "", shared: false, albumUsers: [OWNER_USER],
  assetCount: 20, updatedAt: "2026-11-01T00:00:00.000Z", albumThumbnailAssetId: randomUUID(), ...extra });
const CURRY = album("咖喱");
const ORANGE = album("小橘");

// 模拟宠物模型目录：只为让 Hub 报告「模型已就绪」，扫描结果不在本测试范围。
const petDir = fs.mkdtempSync(path.join(os.tmpdir(), "rules-ui-pet-"));
for (const file of ["worker.py", "recognition.py", "features.py"]) fs.writeFileSync(path.join(petDir, file), "import sys\nsys.exit(1)\n");
for (const model of ["dinov2-small", "yolov10n"]) {
  fs.mkdirSync(path.join(petDir, model, "onnx"), { recursive: true });
  fs.writeFileSync(path.join(petDir, model, "onnx", "model.onnx"), "");
}

const catSvg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#e3eddb"/><path d="M20 78V24L44 39Q61 35 75 39L100 24V78Q60 118 20 78Z" fill="${fill}"/><path d="M36 63h10m24 0h10M53 73h11l-5 6z" stroke="#233635" stroke-width="4" stroke-linecap="round"/></svg>`;
const faceSvg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#dbe6f3"/><circle cx="60" cy="52" r="26" fill="${fill}"/><path d="M22 118c4-24 20-36 38-36s34 12 38 36" fill="${fill}"/></svg>`;

// 每个视口一套全新的 Hub + 模拟 Immich，避免上一轮新建的相册与规则互相影响。
let ctx, api, people, unnamed, pets;
let browser;
let passed = 0;
const ok = (name) => { passed++; console.log(`  [PASS] ${name}`); };
const ruleOf = async (albumId) => (await api(`/api/family/photos/albums/${albumId}/smart-rule`)).json.rule;
const albumIdByName = async (name) => {
  const list = (await api("/api/family/photos/albums")).json;
  const found = (list.albums || list).find((a) => a.albumName === name);
  assert.ok(found, `album ${name} exists`);
  return found.id;
};
async function setup() {
  if (ctx) await ctx.stop();
  ctx = await startFixtureServer({ env: { PET_REVIEW_DIR: petDir, PET_MODEL_DIR: petDir, PET_PYTHON: process.execPath } });
  ctx.mockImmich.addMockAlbum(CURRY);
  ctx.mockImmich.addMockAlbum(ORANGE);
  {
    // 线上旧版「宠物相册对」：Hub 读取时迁移为两只宠物档案 + 两条按宠物规则。
    const db = new DatabaseSync(ctx.hubDbPath);
    db.prepare("INSERT OR REPLACE INTO subject_pairs (owner, kind, rev, settings) VALUES (?, ?, ?, ?)")
      .run(OWNER, "pets", randomUUID(), JSON.stringify({ albums: [CURRY.id, ORANGE.id].sort(), people: [] }));
    db.close();
  }
  api = async (route, body, method = body ? "POST" : "GET") => {
    const r = await fetch(ctx.baseUrl + route, { method, headers: { Cookie: ctx.ownerCookie, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null };
  };
  // 第二位人物在 Immich 中命名，人物多选需要至少两位已命名人物。
  const peopleList = (await api("/api/family/photos/people")).json.people;
  unnamed = peopleList.find((p) => !p.name);
  const renamed = await api(`/api/family/photos/people/${unnamed.id}`, { name: "小宝" }, "PATCH");
  assert.equal(renamed.status, 200, "person rename");
  people = (await api("/api/family/photos/people")).json.people.filter((p) => p.name);
  assert.ok(people.length >= 2, "two named people");
  pets = (await api("/api/family/photos/pet-profiles")).json.pets;
  assert.deepEqual(pets.map((p) => p.name).sort(), ["咖喱", "小橘"].sort(), "旧版宠物相册迁移为两只宠物");
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  async function openPage(viewport, colorScheme = "light") {
    const context = await browser.newContext({ viewport, colorScheme, serviceWorkers: "block" });
    await context.addCookies([{ name: "access_token", value: ctx.ownerCookie.replace("access_token=", ""), url: ctx.baseUrl }]);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.route("**/api/family/photos/assets/**/thumbnail**", (route) => {
      const url = route.request().url();
      route.fulfill({ contentType: "image/svg+xml", body: catSvg(url.includes(ORANGE.id) ? "#f59e0b" : "#a16207") });
    });
    await page.route("**/api/family/photos/people/**/thumbnail**", (route) =>
      route.fulfill({ contentType: "image/svg+xml", body: faceSvg(route.request().url().includes(unnamed.id) ? "#60a5fa" : "#f97316") }));
    return { context, page, errors };
  }
  async function checkLayout(page, name) {
    const geom = await page.evaluate(() => {
      const card = document.querySelector(".modal-card");
      const box = card ? card.getBoundingClientRect() : null;
      const overflow = document.documentElement.scrollWidth > innerWidth + 1 || (card && card.scrollWidth > card.clientWidth + 1);
      const controls = [...document.querySelectorAll(".modal-card button, .modal-card input, .modal-card select, .subject-settings-card button")];
      const clipped = controls.filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && (r.right > innerWidth + 1 || r.left < -1 || (box && (r.right > box.right + 1 || r.left < box.left - 1)));
      }).map((b) => b.textContent.trim() || b.getAttribute("aria-label") || b.id);
      const textOverflow = [...document.querySelectorAll(".rule-type-btn span, .rule-seg-btn span, .modal-footer .btn span")]
        .filter((s) => s.scrollWidth > s.clientWidth + 1).map((s) => s.textContent);
      const small = [...document.querySelectorAll(".modal-card .btn, .rule-type-btn, .rule-seg-btn")]
        .filter((b) => b.getBoundingClientRect().height > 0 && b.getBoundingClientRect().height < 34).map((b) => b.textContent.trim());
      const rows = new Map();
      for (const b of document.querySelectorAll(".rule-type-btn")) {
        const top = Math.round(b.getBoundingClientRect().top);
        rows.set(top, (rows.get(top) || 0) + 1);
      }
      return { overflow, clipped, textOverflow, small, typeRows: [...rows.values()], undef: document.body.innerText.includes("undefined") };
    });
    assert.equal(geom.overflow, false, `horizontal overflow at ${name}`);
    assert.deepEqual(geom.clipped, [], `clipped controls at ${name}`);
    assert.deepEqual(geom.textOverflow, [], `truncated labels at ${name}`);
    assert.deepEqual(geom.small, [], `controls below 34px at ${name}`);
    assert.equal(geom.undef, false, `literal undefined at ${name}`);
    if (geom.typeRows.length) assert.deepEqual(geom.typeRows, [3, 2], `rule types fill two whole rows at ${name}`);
  }
  const shot = async (page, name) => {
    await page.locator(".toast").waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
    await page.screenshot({ path: path.join(SHOT_DIR, name) });
  };

  async function openCreate(page) {
    await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`);
    await page.locator('[data-action="photo-create-album"]').first().click();
    await page.locator('[data-modal-id="album-create"]').waitFor();
  }

  async function runSuite(viewport, scheme, tag) {
    await setup();
    const { context, page, errors } = await openPage(viewport, scheme);
    const wide = viewport.width >= 1000;

    // 1. 新建相册默认关闭智能规则：只有名字，直接创建为普通相册。
    await openCreate(page);
    assert.equal(await page.locator("#create-rule-on").isChecked(), false);
    assert.equal(await page.locator(".rule-panel").count(), 0, "规则关闭时不出现任何多余问题");
    await checkLayout(page, `${tag} create default`);
    await shot(page, `album-create-default-${tag}.png`);
    const plainName = `普通相册${tag}`;
    await page.fill("#album-create-name", plainName);
    await page.click('[data-action="album-create-submit"]');
    await page.locator('[data-modal-id="album-create"]').waitFor({ state: "detached" });
    await page.locator(".toast", { hasText: `已创建相册「${plainName}」` }).waitFor();
    const plainRule = await ruleOf(await albumIdByName(plainName));
    assert.equal(plainRule.updatedAt, null, "普通相册不写入规则");
    ok(`${tag} 新建相册默认关闭智能规则，直接创建普通相册`);

    // 2. 打开规则 → 按宠物，多选两只并选「同时出现（合照）」。
    await openCreate(page);
    await page.click('[data-action="album-create-submit"]');
    await page.locator(".toast", { hasText: "请填写相册名字" }).waitFor();
    const petName = `合照${tag}`;
    await page.fill("#album-create-name", petName);
    await page.locator("label.rule-switch-row").click();
    await page.locator(".rule-panel").waitFor();
    assert.equal(await page.locator(".rule-type-btn").count(), 5);
    assert.equal(await page.locator('.rule-type-btn[aria-checked="true"]').innerText(), "智能自动");
    await page.click('.rule-type-btn[data-mode="pets"]');
    await page.locator('.rule-pick[data-kind="pets"]').nth(1).waitFor();
    assert.equal(await page.locator(".rule-seg").count(), 0, "只选一只时没有组合方式");
    for (const pet of pets) await page.click(`.rule-pick[data-kind="pets"][data-id="${pet.id}"]`);
    await page.locator(".rule-seg").waitFor();
    await page.click('.rule-seg-btn[data-value="all"]');
    assert.equal(await page.locator('.rule-seg-btn[aria-checked="true"]').innerText(), "同时出现（合照）");
    assert.equal(await page.locator('[data-rule-field="autoJoin"]').isChecked(), false, "默认进待确认建议");
    assert.equal(await page.locator('.rule-manage-link[data-action="subject-setup-open"]').count(), 1);
    assert.equal(await page.locator(".rule-pick.is-selected .photo-select-check.checked").count(), 2);
    await checkLayout(page, `${tag} create pets`);
    await shot(page, `album-create-pets-${tag}.png`);
    await page.click('[data-action="album-create-submit"]');
    await page.locator('[data-modal-id="album-create"]').waitFor({ state: "detached" });
    const petRule = await ruleOf(await albumIdByName(petName));
    assert.equal(petRule.matchMode, "pets");
    assert.deepEqual([...petRule.petIds].sort(), pets.map((p) => p.id).sort());
    assert.equal(petRule.multiMatch, "all");
    assert.equal(petRule.requireConfirm, true);
    ok(`${tag} 新建相册打开规则：多选宠物 + 合照，默认待确认`);

    // 3. 打开规则 → 按人物，多选两位 + 合集 + 识别后自动加入。
    await openCreate(page);
    const peopleName = `家人${tag}`;
    await page.fill("#album-create-name", peopleName);
    await page.locator("label.rule-switch-row").click();
    await page.click('.rule-type-btn[data-mode="people"]');
    // 「识别后自动加入」不跨类型继承：勾选后切到别的类型再切回，应恢复为待确认。
    await page.locator('[data-rule-field="autoJoin"]').check();
    await page.click('.rule-type-btn[data-mode="pets"]');
    assert.equal(await page.locator('[data-rule-field="autoJoin"]').isChecked(), false, "切换类型后自动加入重置");
    await page.click('.rule-type-btn[data-mode="people"]');
    assert.equal(await page.locator('[data-rule-field="autoJoin"]').isChecked(), false, "切回人物也不继承自动加入");
    await page.locator('.rule-pick[data-kind="people"]').nth(1).waitFor();
    for (const person of people.slice(0, 2)) await page.click(`.rule-pick[data-kind="people"][data-id="${person.id}"]`);
    await page.locator(".rule-seg").waitFor();
    assert.equal(await page.locator('.rule-seg-btn[aria-checked="true"]').innerText(), "包含任意一位（合集）");
    await page.locator('[data-rule-field="autoJoin"]').check();
    await page.locator(".subject-note", { hasText: "识别出的照片直接加入" }).waitFor();
    await checkLayout(page, `${tag} create people`);
    await shot(page, `album-create-people-${tag}.png`);
    await page.click('[data-action="album-create-submit"]');
    await page.locator('[data-modal-id="album-create"]').waitFor({ state: "detached" });
    const peopleRule = await ruleOf(await albumIdByName(peopleName));
    assert.equal(peopleRule.matchMode, "people");
    assert.deepEqual([...peopleRule.personIds].sort(), people.slice(0, 2).map((p) => p.id).sort());
    assert.equal(peopleRule.multiMatch, "any");
    assert.equal(peopleRule.requireConfirm, false);
    assert.equal(peopleRule.autoAdd, true);
    ok(`${tag} 新建相册打开规则：多选人物 + 合集 + 自动加入`);

    // 4. 已有相册复用同一套规则表单：迁移来的「咖喱」相册加选小橘、改合集，再改回以图搜图。
    await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`);
    await page.click(`[data-action="photo-open-album"][data-album-id="${CURRY.id}"]`);
    const openRule = async () => {
      await page.click('.photo-album-detail-head [data-action="action-more-toggle"]');
      await page.click('.photo-album-detail-head [data-action="photo-open-smart-rule"]');
      await page.locator('[data-modal-id="smart-rule"] .rule-form').waitFor();
    };
    await openRule();
    assert.equal(await page.locator("#edit-rule-on").isChecked(), true);
    assert.equal(await page.locator('.rule-type-btn[aria-checked="true"]').innerText(), "按宠物");
    const curryPet = pets.find((p) => p.refAlbumId === CURRY.id);
    const orangePet = pets.find((p) => p.refAlbumId === ORANGE.id);
    await page.locator(`.rule-pick.is-selected[data-id="${curryPet.id}"]`).waitFor();
    await page.click(`.rule-pick[data-id="${orangePet.id}"]`);
    await page.locator(".rule-seg").waitFor();
    await checkLayout(page, `${tag} edit pets`);
    if (!wide && scheme === "light") await shot(page, `album-rule-edit-pets-${tag}.png`);
    await page.click('[data-action="photo-save-smart-rule"]');
    await page.locator('[data-modal-id="smart-rule"]').waitFor({ state: "detached" });
    const edited = await ruleOf(CURRY.id);
    assert.deepEqual([...edited.petIds].sort(), [curryPet.id, orangePet.id].sort());
    assert.equal(edited.multiMatch, "any");
    await openRule();
    await page.click('.rule-type-btn[data-mode="visual"]');
    await page.fill("#edit-rule-keywords", "orange cat");
    await page.click('[data-action="photo-save-smart-rule"]');
    await page.locator('[data-modal-id="smart-rule"]').waitFor({ state: "detached" });
    const visual = await ruleOf(CURRY.id);
    assert.equal(visual.matchMode, "visual");
    assert.equal(visual.keywords, "orange cat");
    // 恢复为单宠规则，下一轮用例从同一状态开始。
    assert.equal((await api(`/api/family/photos/albums/${CURRY.id}/smart-rule`, { matchMode: "pets", petIds: [curryPet.id] }, "PUT")).status, 200);
    ok(`${tag} 已有相册规则可随时切换类型、增删宠物`);

    // 5. 云相册设置只剩「宠物识别维护」，没有相册绑定入口；管理视图可从规则快捷入口进入。
    await page.goto(`${ctx.baseUrl}/#tab=photos&sub=albums`);
    await page.locator('[data-action="open-photos-settings"]').first().click();
    const card = page.locator(".subject-settings-card");
    await card.locator(".subject-settings-row", { hasText: "宠物识别维护" }).waitFor();
    const cardText = await card.innerText();
    assert.doesNotMatch(cardText, /宠物相册|人物相册|绑定/);
    assert.equal(await card.locator("select").count(), 0);
    assert.equal(await page.locator('[data-modal-id="photos-settings"]').getByText("人物相册").count(), 0);
    await card.locator(".subject-settings-row", { hasText: "咖喱" }).waitFor();
    await card.scrollIntoViewIfNeeded();
    await checkLayout(page, `${tag} settings`);
    await shot(page, `photos-settings-${tag}.png`);
    await card.locator('[data-action="subject-setup-open"]').click();
    const manager = page.locator('[data-modal-id="pet-manager"]');
    await manager.locator(".pet-mgr-row", { hasText: "小橘" }).waitFor();
    assert.doesNotMatch(await manager.innerText(), /绑定/);
    await manager.locator('[data-action="pet-edit"][data-id=""]').click();
    await manager.locator("#pet-edit-name").fill(`豆豆${tag}`);
    await manager.locator("#pet-edit-ref").selectOption(ORANGE.id);
    await checkLayout(page, `${tag} pet manager`);
    if (scheme === "light") await shot(page, `pet-manager-${tag}.png`);
    await manager.locator('[data-action="pet-save"]').click();
    await manager.locator(".pet-mgr-row", { hasText: `豆豆${tag}` }).waitFor();
    const added = (await api("/api/family/photos/pet-profiles")).json.pets.find((p) => p.name === `豆豆${tag}`);
    assert.equal(added.refAlbumId, ORANGE.id);
    await manager.locator(`[data-action="pet-delete"][data-id="${added.id}"]`).click();
    await page.click("#fh-dialog-ok");
    await manager.locator(".pet-mgr-row", { hasText: `豆豆${tag}` }).waitFor({ state: "detached" });
    await manager.locator('[data-action="subject-setup-close"]').click();
    await manager.waitFor({ state: "detached" });
    ok(`${tag} 云相册设置只保留宠物识别维护（无相册绑定），可增删宠物`);

    assert.deepEqual(errors, [], `no page errors (${tag})`);
    await context.close();
  }

  await runSuite({ width: 390, height: 844 }, "light", "390-light");
  await runSuite({ width: 390, height: 844 }, "dark", "390-dark");
  await runSuite({ width: 1280, height: 800 }, "light", "1280");
  console.log(`PASS 统一相册智能规则 UI（${passed} 项），截图：${SHOT_DIR}`);
} finally {
  if (browser) await browser.close();
  if (ctx) await ctx.stop();
  fs.rmSync(petDir, { recursive: true, force: true });
}
