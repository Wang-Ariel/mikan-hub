"use strict";

// A scan is read-only. Only a current, owner-bound suggestion can be applied.
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const familyShare = require('./family-share');
const ROOT = '/api/family/photos/album-review';
const jobTTL = 6 * 3600 * 1000;
const maxPhotos = 50000;
const LEGACY_PAGE = 48;
const DEFAULT_BATCH_SIZE = 24;
const MAX_BATCH_SIZE = 30;
const MAX_COMPLETED_REQUESTS = 100;
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { reviewStatus: status }); };
const hash = value => createHash('sha256').update(value).digest('hex');
const jobKey = (userId, owner, kind, source = '') => hash(JSON.stringify([userId, owner, kind, source]));
const bindingId = snap => hash(JSON.stringify([snap.userId, snap.immichUserId, snap.updatedAt, snap.keyHash]));
const expired = job => Date.now() - (job.scannedAt ?? job.touched) >= jobTTL;
const transient = () => ({deferred:new Map(),batchMaps:new Map(),deferSeq:0,completedRequests:new Map()});

const isNonEmptyStr = value => typeof value === 'string' && value.length > 0;
const isNonNegInt = value => Number.isInteger(value) && value >= 0;
const featureUserDir = userId => hash(String(userId));
const featureKey = (userId, owner, kind, binding, source = '', albumIds = []) => {
  const sorted = Array.isArray(albumIds) ? [...albumIds].filter(isNonEmptyStr).sort() : [];
  return hash(JSON.stringify(kind === 'family' ? [userId, owner, 'family', source, binding, sorted] : [userId, owner, 'pets', binding, sorted]));
};

function projectAlbum(a) {
  return {
    id: a.id,
    ...(a.name !== undefined ? { name: a.name } : {}),
    ...(a.canAdd !== undefined ? { canAdd: Boolean(a.canAdd) } : {}),
    ...(Number.isFinite(a.count) ? { count: a.count } : {}),
    ...(a.shared !== undefined ? { shared: Boolean(a.shared) } : {}),
  };
}
function projectItem(x) {
  return {
    ticket: x.ticket,
    id: x.id,
    to: x.to,
    from: x.from ?? null,
    inTarget: Boolean(x.inTarget),
    inOther: Boolean(x.inOther),
    action: x.action,
    ...(x.date !== undefined ? { date: x.date } : {}),
    ...(x.score !== undefined ? { score: Number.isFinite(x.score) ? x.score : null } : {}),
  };
}
function validItem(x, targets) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  if (!isNonEmptyStr(x.id) || !isNonEmptyStr(x.ticket) || !targets.includes(x.to)) return false;
  if (x.from != null && (!isNonEmptyStr(x.from) || !targets.includes(x.from) || x.from === x.to)) return false;
  if (!['add', 'move', 'unlink'].includes(x.action)) return false;
  if (x.inTarget !== undefined && typeof x.inTarget !== 'boolean') return false;
  if (x.inOther !== undefined && typeof x.inOther !== 'boolean') return false;
  if (x.date !== undefined && typeof x.date !== 'string') return false;
  if (x.score !== undefined && x.score !== null && !Number.isFinite(x.score)) return false;
  if (x.action === 'add' && (x.from || x.inTarget)) return false;
  if (x.action === 'move' && (!x.from || x.inTarget)) return false;
  if (x.action === 'unlink' && (!x.from || !x.inTarget)) return false;
  return true;
}

// 可重建的短期缓存，不备份特征或任务上下文。长期反馈仍由 hub DB 备份。
function reviewStore(dir) {
  const file = key => path.join(dir, `${key}.json`);
  const remove = key => { try { fs.rmSync(file(key), {force:true}); } catch { /* 非关键缓存清理失败不阻断服务 */ } };
  const removeStrict = key => {
    const dest = file(key);
    try { fs.rmSync(dest, {force:true}); } catch {
      fail('无法清理旧扫描快照，已中止写入以防状态不一致，请重试。', 503);
    }
    if (fs.existsSync(dest)) fail('无法清理旧扫描快照，已中止写入以防状态不一致，请重试。', 503);
  };
  function save(job) {
    const {id,userId,owner,kind,source,scope,rev,binding,configFingerprint,scannedAt,
      processed,total,skipped,items,albums,targets} = job;
    const data = {
      version:1,status:'ready',id,userId,owner,kind,rev,binding,configFingerprint,scannedAt,
      runtime:job.runtime, referenceVersion:job.referenceVersion, mode:job.mode,
      needsRecompare:job.needsRecompare===true,
      referenceMembers:job.referenceMembers,
      processed: isNonNegInt(processed) ? processed : 0,
      total: isNonNegInt(total) ? total : 0,
      skipped: isNonNegInt(skipped) ? skipped : 0,
      targets: Array.isArray(targets) ? [...targets] : [],
      watch: Array.isArray(job.watch) ? [...job.watch] : Array.isArray(targets) ? [...targets] : [],
      anchor: Array.isArray(job.anchor) ? [...job.anchor] : [],
      albums: Array.isArray(albums) ? albums.map(projectAlbum) : [],
      items: Array.isArray(items) ? items.map(projectItem) : [],
      ...(kind==='family' ? { source, scope: scope ? { source:scope.source, rev:scope.rev, configFingerprint:scope.configFingerprint, albums:[...scope.albums] } : undefined } : {}),
    };
    const dest = file(jobKey(userId,owner,kind,source)), tmp = `${dest}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
      fs.renameSync(tmp,dest);
    } catch {
      console.warn('相册扫描缓存写入失败');
    } finally {
      try { fs.rmSync(tmp,{force:true}); } catch {}
    }
  }
  function load() {
    const jobs = new Map();
    let entries;
    try {
      if (!fs.existsSync(dir)) return jobs;
      entries = fs.readdirSync(dir);
    } catch {
      console.warn('相册扫描缓存目录不可读，已降级为空缓存');
      return jobs;
    }
    for (const name of entries) {
      if (/^[a-f0-9]{64}\.json\.[a-f0-9-]+\.tmp$/.test(name)) {
        try { fs.rmSync(path.join(dir,name),{force:true}); } catch {}
        continue;
      }
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const key = name.slice(0,-5);
      let j;
      try { j = JSON.parse(fs.readFileSync(file(key),'utf8')); } catch { /* 缓存损坏时按未扫描处理 */ }
      const targetsOk = Array.isArray(j?.targets) && j.targets.length>=1 && j.targets.length<=MAX_TARGETS &&
        j.targets.every(isNonEmptyStr) && new Set(j.targets).size===j.targets.length;
      // 旧快照没有 watch：等同目标。宠物的参考相册排在目标之后。
      const watch = targetsOk && j.watch===undefined ? [...j.targets] : j?.watch;
      const watchOk = targetsOk && Array.isArray(watch) && watch.length<=MAX_TARGETS*2 && watch.every(isNonEmptyStr) &&
        new Set(watch).size===watch.length && j.targets.every((id,i)=>watch[i]===id) &&
        (j.kind!=='family' || watch.length===j.targets.length) &&
        (j.anchor===undefined || (Array.isArray(j.anchor) && j.anchor.every(isNonEmptyStr)));
      const albumsOk = watchOk && Array.isArray(j.albums) && j.albums.length===watch.length &&
        j.albums.every((a,i)=>a && typeof a==='object' && !Array.isArray(a) && a.id===watch[i] &&
          (a.name===undefined || typeof a.name==='string') &&
          (a.canAdd===undefined || typeof a.canAdd==='boolean') &&
          (a.shared===undefined || typeof a.shared==='boolean') &&
          (a.count===undefined || Number.isFinite(a.count)));
      const itemsOk = targetsOk && Array.isArray(j.items) && j.items.every(x=>validItem(x,j.targets));
      const familyOk = j?.kind!=='family' || (
        isNonEmptyStr(j.source) && j.scope && typeof j.scope==='object' && !Array.isArray(j.scope) &&
        j.source===j.scope.source && j.rev===j.scope.rev && j.configFingerprint===j.scope.configFingerprint &&
        Array.isArray(j.scope.albums) && JSON.stringify(j.targets)===JSON.stringify(j.scope.albums) &&
        albumsOk && j.albums.every(a=>a.canAdd===true && a.shared===true) &&
        itemsOk && j.items.every(x=>!x.from && !x.inTarget && !x.inOther && x.action==='add')
      );
      if (!j || typeof j!=='object' || Array.isArray(j) || j.version!==1 || j.status!=='ready' ||
          !isNonEmptyStr(j.id) || !isNonEmptyStr(j.userId) || !isNonEmptyStr(j.owner) ||
          !isNonEmptyStr(j.rev) || !isNonEmptyStr(j.binding) || !isNonEmptyStr(j.configFingerprint) ||
          !['family','pets','people'].includes(j.kind) || (j.kind!=='family' && j.source!==undefined) ||
          key!==jobKey(j.userId,j.owner,j.kind,j.source) ||
          !Number.isFinite(j.scannedAt) || j.scannedAt<=0 || j.scannedAt>Date.now() || expired(j) ||
          (j.processed!==undefined && !isNonNegInt(j.processed)) ||
          (j.total!==undefined && !isNonNegInt(j.total)) ||
          (j.skipped!==undefined && !isNonNegInt(j.skipped)) ||
          !targetsOk || !albumsOk || !itemsOk || !familyOk) {
        remove(key); continue;
      }
      jobs.set(key,{
        id:j.id, userId:j.userId, owner:j.owner, kind:j.kind, rev:j.rev, binding:j.binding,
        configFingerprint:j.configFingerprint, scannedAt:j.scannedAt,
        runtime:typeof j.runtime==='string'?j.runtime:undefined,
        referenceVersion:typeof j.referenceVersion==='string'?j.referenceVersion:undefined,
        needsRecompare:j.needsRecompare===true,
        referenceMembers:Array.isArray(j.referenceMembers) && j.referenceMembers.length===watch.length &&
          j.referenceMembers.every((ids,i)=>Array.isArray(ids) && ids.length===j.albums[i].count &&
            ids.every(id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)) && new Set(ids).size===ids.length)
          ? j.referenceMembers : undefined,
        mode:['incremental','full'].includes(j.mode)?j.mode:undefined,
        processed:j.processed ?? 0, total:j.total ?? 0, skipped:j.skipped ?? 0,
        targets:[...j.targets],
        watch:[...watch],
        anchor:Array.isArray(j.anchor) ? [...j.anchor] : [],
        albums:j.albums.map(projectAlbum),
        items:j.items.map(projectItem),
        ...(j.kind==='family' ? {
          source:j.source,
          scope:{source:j.scope.source,rev:j.scope.rev,configFingerprint:j.scope.configFingerprint,albums:[...j.scope.albums]},
        } : {}),
        key,state:'ready',touched:j.scannedAt,...transient(),
      });
    }
    return jobs;
  }
  return {load,save,remove,removeStrict};
}
function clampBatchSize(raw) {
  if (raw == null || raw === '') return DEFAULT_BATCH_SIZE;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, parsed);
}
const petDir = process.env.PET_REVIEW_DIR;
const models = process.env.PET_MODEL_DIR;
const petScripts = ['worker.py', 'recognition.py', 'features.py'];
const petModels = ['yolov10n', 'dinov2-small'];
function petReady(dir = petDir, weights = models) {
  return !!(dir && weights && petScripts.every(name => fs.existsSync(path.join(dir, name))) &&
    petModels.every(m => fs.existsSync(path.join(weights, m, 'onnx', 'model.onnx'))));
}

// 发布解包会改写脚本时间戳；只按内容使增量基线失效。大模型仍由 worker 核对完整摘要。
function petRuntime(dir = petDir, weights = models) {
  if (!petReady(dir, weights)) return '';
  const scripts = petScripts.map(name => hash(fs.readFileSync(path.join(dir, name))));
  const stamps = petModels.map(name => {
    const { size, mtimeMs } = fs.statSync(path.join(weights, name, 'onnx', 'model.onnx'));
    return [size, mtimeMs];
  });
  return hash(JSON.stringify([scripts, stamps]));
}
const referenceVersion = selected => hash(JSON.stringify(selected.map(a=>[a?.id,a?.name,a?.count,a?.updatedAt,a?.shared])));

// 统一智能规则：宠物档案与相册规则解耦。旧版 subject_pairs 只读保留，启动时一次性迁移。
const SUBJECT_MODES = ['pets', 'people'];
const MAX_RULE_IDS = 12;
const MAX_PETS = 12;
const MAX_SAMPLES = 200;
const MAX_TARGETS = 64;
const legacyPetId = (owner, album) => 'pet-' + hash(JSON.stringify(['legacy', owner, album])).slice(0, 20);
const laneKey = kind => JSON.stringify(['lane-v2', kind]);
const legacyPairKey = (kind, settings) => JSON.stringify([kind, settings.albums, settings.people]);
function parseIds(raw) {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? [...new Set(v.filter(isNonEmptyStr))] : [];
  } catch { return []; }
}
function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
}
function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS subject_pairs (
    owner TEXT NOT NULL, kind TEXT NOT NULL, rev TEXT NOT NULL, settings TEXT NOT NULL,
    PRIMARY KEY(owner, kind));
    CREATE TABLE IF NOT EXISTS subject_feedback (
    owner TEXT NOT NULL, pair TEXT NOT NULL, asset TEXT NOT NULL, choice TEXT NOT NULL,
    PRIMARY KEY(owner,pair,asset));
    CREATE TABLE IF NOT EXISTS photo_album_smart_rules (
      user_id TEXT NOT NULL, album_id TEXT NOT NULL, match_mode TEXT NOT NULL DEFAULT 'auto',
      keywords TEXT NOT NULL DEFAULT '', auto_add INTEGER NOT NULL DEFAULT 1,
      max_visual_items INTEGER NOT NULL DEFAULT 24, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, album_id));
    CREATE TABLE IF NOT EXISTS photo_pet_profiles (
      owner TEXT NOT NULL, pet_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
      ref_album_id TEXT NOT NULL DEFAULT '', sample_asset_ids TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'user', PRIMARY KEY(owner, pet_id));
    CREATE TABLE IF NOT EXISTS photo_rule_migrations (
      owner TEXT NOT NULL, kind TEXT NOT NULL, rev TEXT NOT NULL, albums TEXT NOT NULL,
      prev_rules TEXT NOT NULL DEFAULT '[]', migrated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, kind, rev));
    CREATE TABLE IF NOT EXISTS photo_subject_feedback (
      owner TEXT NOT NULL, kind TEXT NOT NULL, asset TEXT NOT NULL, choice TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user', updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, kind, asset));
    CREATE TABLE IF NOT EXISTS photo_subject_album_decisions (
      owner TEXT NOT NULL, kind TEXT NOT NULL, asset TEXT NOT NULL, album TEXT NOT NULL, choice TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, kind, asset, album));
    CREATE TABLE IF NOT EXISTS photo_subject_auto_receipts (
      owner TEXT NOT NULL, kind TEXT NOT NULL, asset TEXT NOT NULL, album TEXT NOT NULL, added_at INTEGER NOT NULL,
      PRIMARY KEY(owner, kind, asset, album));`);
  // 宠物档案来源：legacy = 旧版相册对自动建立且未经档案接口改过；user = 人工创建或改过，旧版接口不重置、不清理。
  if (!tableColumns(db, 'photo_pet_profiles').includes('source')) db.exec("ALTER TABLE photo_pet_profiles ADD COLUMN source TEXT NOT NULL DEFAULT 'user'");
  const cols = tableColumns(db, 'photo_album_smart_rules');
  const add = (name, ddl) => { if (!cols.includes(name)) db.exec(`ALTER TABLE photo_album_smart_rules ADD COLUMN ${ddl}`); };
  add('pet_ids', "pet_ids TEXT NOT NULL DEFAULT '[]'");
  add('person_ids', "person_ids TEXT NOT NULL DEFAULT '[]'");
  add('multi_match', "multi_match TEXT NOT NULL DEFAULT 'any'");
  add('require_confirm', 'require_confirm INTEGER NOT NULL DEFAULT 1');
  add('owner', "owner TEXT NOT NULL DEFAULT ''");
  // 规则来源：legacy = 由旧版迁移或旧版两本相册接口写入且之后未被用户在智能规则里改过；user = 用户在新版里保存；
  // 空 = 早于本字段的旧规则（只有首次迁移可以接管，之后同样受保护）。
  add('source', "source TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_smart_rules_owner_mode ON photo_album_smart_rules(owner, match_mode)');
  // 早期版本把「已加入某相册」与身份判定混存在一行里：拆到按相册的决定表，身份表只留 pet:/neither/keep。
  db.exec(`INSERT OR IGNORE INTO photo_subject_album_decisions (owner, kind, asset, album, choice, updated_at)
    SELECT owner, kind, asset, substr(choice, 7), 'added', updated_at FROM photo_subject_feedback WHERE choice LIKE 'album:%';
    DELETE FROM photo_subject_feedback WHERE choice LIKE 'album:%';`);
  return migrateLegacyPairs(db);
}
// 幂等：每个 (owner, kind, rev) 只迁移一次；之后用户对规则的修改不会被重复覆盖。旧表和旧反馈原样保留。
function migrateLegacyPairs(db, now = Date.now()) {
  const rows = db.prepare('SELECT owner, kind, rev, settings FROM subject_pairs').all();
  let migrated = 0;
  for (const row of rows) {
    if (!SUBJECT_MODES.includes(row.kind)) continue;
    if (db.prepare('SELECT 1 FROM photo_rule_migrations WHERE owner=? AND kind=? AND rev=?').get(row.owner, row.kind, row.rev)) continue;
    let settings;
    try { settings = JSON.parse(row.settings); } catch { settings = null; }
    const albums = Array.isArray(settings?.albums) ? settings.albums.filter(isNonEmptyStr) : [];
    const people = Array.isArray(settings?.people) ? settings.people : [];
    if (!albums.length || (row.kind === 'people' && albums.some((_, i) => !isNonEmptyStr(people[i])))) {
      console.warn(`[album-rules] 旧版${row.kind === 'pets' ? '宠物' : '人物'}相册设置无法识别，未迁移`);
      db.prepare("INSERT OR IGNORE INTO photo_rule_migrations (owner, kind, rev, albums, prev_rules, migrated_at) VALUES (?, ?, ?, '[]', '[]', ?)")
        .run(row.owner, row.kind, row.rev, now);
      continue;
    }
    let users = [];
    try {
      users = db.prepare('SELECT DISTINCT pingvin_user_id AS id FROM immich_backup_keys WHERE immich_user_id=? AND pingvin_user_id IS NOT NULL')
        .all(row.owner).map(x => x.id).filter(isNonEmptyStr);
    } catch { /* 独立测试库可能没有账号表 */ }
    if (!users.length) users = [`immich:${row.owner}`];
    db.exec('BEGIN IMMEDIATE');
    try {
      const prev = db.prepare(`SELECT * FROM photo_album_smart_rules WHERE album_id IN (${albums.map(() => '?').join(',')})`).all(...albums);
      // 旧版里新的一对相册替换上一对：仍归属旧版（legacy）的同类规则退出管理，用户自己改过的不动。
      const firstTime = !db.prepare('SELECT 1 FROM photo_rule_migrations WHERE owner=? AND kind=?').get(row.owner, row.kind);
      removeLegacyRules(db, row.owner, row.kind, albums);
      const upsert = db.prepare(`INSERT OR REPLACE INTO photo_album_smart_rules
        (user_id, album_id, match_mode, keywords, auto_add, max_visual_items, updated_at, pet_ids, person_ids, multi_match, require_confirm, owner, source)
        VALUES (?, ?, ?, '', 0, 48, ?, ?, ?, 'any', 1, ?, 'legacy')`);
      albums.forEach((album, i) => {
        // 用户在新版里保存过的规则永不覆写；早于来源字段的旧规则只在第一次迁移时由旧版接管。
        if (userOwnsRule(db, row.owner, album, users, firstTime ? ['user'] : undefined)) return;
        let petIds = [];
        if (row.kind === 'pets') {
          const petId = legacyPetId(row.owner, album);
          db.prepare(`INSERT OR IGNORE INTO photo_pet_profiles (owner, pet_id, name, ref_album_id, sample_asset_ids, updated_at, source)
            VALUES (?, ?, '', ?, '[]', ?, 'legacy')`).run(row.owner, petId, album, now);
          petIds = [petId];
        }
        const personIds = row.kind === 'people' ? [people[i]] : [];
        for (const user of users) upsert.run(user, album, row.kind, now, JSON.stringify(petIds), JSON.stringify(personIds), row.owner);
      });
      // 历史确认、排除与「保留现状」反馈写入新表：宠物确认为身份（pet:<宠物>），人物确认为按相册的「已加入」；旧行不删除。
      // 后一次旧版迁移覆盖前一次迁移来的身份反馈，但绝不覆盖用户在新版里做过的决定。
      const upsertFeedback = db.prepare(`INSERT INTO photo_subject_feedback (owner, kind, asset, choice, source, updated_at)
        VALUES (?, ?, ?, ?, 'legacy', ?)
        ON CONFLICT(owner, kind, asset) DO UPDATE SET choice=excluded.choice, updated_at=excluded.updated_at
        WHERE photo_subject_feedback.source='legacy'`);
      for (const fb of db.prepare('SELECT asset, choice FROM subject_feedback WHERE owner=? AND pair=?')
        .all(row.owner, legacyPairKey(row.kind, settings))) {
        if (row.kind === 'people' && albums.includes(fb.choice)) {
          db.prepare(`INSERT OR IGNORE INTO photo_subject_album_decisions (owner, kind, asset, album, choice, updated_at) VALUES (?, 'people', ?, ?, 'added', ?)`)
            .run(row.owner, fb.asset, fb.choice, now);
          continue;
        }
        const choice = ['keep', 'neither'].includes(fb.choice) ? fb.choice
          : row.kind === 'pets' && albums.includes(fb.choice) ? `pet:${legacyPetId(row.owner, fb.choice)}` : null;
        if (choice) upsertFeedback.run(row.owner, row.kind, fb.asset, choice, now);
      }
      if (row.kind === 'pets') dropUnusedLegacyPets(db, row.owner);
      db.prepare('INSERT INTO photo_rule_migrations (owner, kind, rev, albums, prev_rules, migrated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(row.owner, row.kind, row.rev, JSON.stringify(albums), JSON.stringify(prev), now);
      db.exec('COMMIT');
      migrated++;
    } catch (err) {
      db.exec('ROLLBACK');
      console.warn(`[album-rules] 旧版相册设置迁移失败：${err.message}`);
      throw err;
    }
  }
  return migrated;
}
// 旧版写入的规则按来源标记（source='legacy'）识别，不依赖时间戳：只移除仍归属旧版、不在 keep 里的同类规则。
function removeLegacyRules(db, owner, kind, keep = []) {
  const rows = db.prepare("SELECT user_id, album_id FROM photo_album_smart_rules WHERE owner=? AND match_mode=? AND source='legacy'").all(owner, kind);
  for (const r of rows) {
    if (!keep.includes(r.album_id)) db.prepare('DELETE FROM photo_album_smart_rules WHERE user_id=? AND album_id=?').run(r.user_id, r.album_id);
  }
}
// 这本相册是否已有用户自己设置的规则（任一登录别名、任一匹配方式）；默认把早于来源字段的旧规则也算作用户的。
function userOwnsRule(db, owner, album, userIds = [], sources = ['user', '']) {
  const marks = sources.map(() => '?').join(',');
  const byOwner = db.prepare(`SELECT 1 FROM photo_album_smart_rules WHERE owner=? AND album_id=? AND source IN (${marks})`).get(owner, album, ...sources);
  if (byOwner) return true;
  return userIds.some(u => db.prepare(`SELECT 1 FROM photo_album_smart_rules WHERE user_id=? AND album_id=? AND source IN (${marks})`)
    .get(String(u), album, ...sources));
}
// 由旧版建立、未经人工改动且已没有任何规则引用的宠物一并清理，避免反复换对后宠物越积越多。
function dropUnusedLegacyPets(db, owner) {
  const used = new Set();
  for (const r of db.prepare("SELECT pet_ids FROM photo_album_smart_rules WHERE owner=? AND match_mode='pets'").all(owner)) {
    for (const id of parseIds(r.pet_ids)) used.add(id);
  }
  for (const pet of db.prepare("SELECT pet_id FROM photo_pet_profiles WHERE owner=? AND source='legacy'").all(owner)) {
    if (!used.has(pet.pet_id)) db.prepare('DELETE FROM photo_pet_profiles WHERE owner=? AND pet_id=?').run(owner, pet.pet_id);
  }
}
// 旧版写入（回滚后再升级、或旧脚本直接写库）在读取时补迁移；无待迁移行时只是一次索引查询。
function ensureMigrated(db) {
  const pending = db.prepare(`SELECT 1 FROM subject_pairs p WHERE p.kind IN ('pets','people') AND NOT EXISTS
    (SELECT 1 FROM photo_rule_migrations m WHERE m.owner=p.owner AND m.kind=p.kind AND m.rev=p.rev) LIMIT 1`).get();
  if (pending) migrateLegacyPairs(db);
}
function petProfiles(db, owner) {
  return db.prepare('SELECT pet_id, name, ref_album_id, sample_asset_ids, updated_at FROM photo_pet_profiles WHERE owner=? ORDER BY pet_id')
    .all(owner).map(r => ({ id: r.pet_id, name: r.name, refAlbumId: r.ref_album_id || '', samples: parseIds(r.sample_asset_ids), updatedAt: r.updated_at }));
}
function subjectRules(db, owner) {
  const rows = db.prepare(`SELECT album_id, match_mode, pet_ids, person_ids, multi_match, require_confirm, updated_at
    FROM photo_album_smart_rules WHERE owner=? AND match_mode IN ('pets','people') ORDER BY updated_at DESC, user_id`).all(owner);
  const out = new Map();
  for (const r of rows) {
    if (out.has(r.album_id)) continue; // 同一图库的登录别名各存一行时，以最近一次修改为准。
    out.set(r.album_id, { kind: r.match_mode, ids: parseIds(r.match_mode === 'pets' ? r.pet_ids : r.person_ids).slice(0, MAX_RULE_IDS),
      multi: r.multi_match === 'all' ? 'all' : 'any', confirm: r.require_confirm !== 0 });
  }
  return out;
}
// 一个图库每类一条通道：目标为该类规则下的全部相册；宠物另含参考相册（watch）。
function pairs(db, owner) {
  ensureMigrated(db);
  const rules = subjectRules(db, owner);
  const profiles = new Map(petProfiles(db, owner).map(p => [p.id, p]));
  const anchorRow = db.prepare("SELECT albums FROM photo_rule_migrations WHERE owner=? AND kind='pets' AND rev NOT LIKE 'adapter-%' ORDER BY migrated_at DESC LIMIT 1").get(owner);
  const out = [];
  for (const kind of SUBJECT_MODES) {
    const config = {};
    for (const [album, rule] of rules) {
      if (rule.kind !== kind) continue;
      // 规则里有已不存在的宠物时整条不生效，不悄悄缩小成剩下的宠物。
      if (kind === 'pets' && rule.ids.some(id => !profiles.has(id))) continue;
      const ids = rule.ids;
      if (ids.length) config[album] = { ids: [...ids].sort(), multi: ids.length > 1 ? rule.multi : 'any', confirm: rule.confirm };
    }
    const albums = Object.keys(config).sort();
    if (!albums.length) continue;
    const ruleMap = Object.fromEntries(albums.map(a => [a, config[a]]));
    const subjects = [...new Set(albums.flatMap(a => ruleMap[a].ids))].sort();
    // 已登记的全部宠物一起参与识别（多一只对照能提高区分度），规则只决定分发到哪本相册。
    const pets = kind === 'pets'
      ? [...profiles.values()].map(p => ({ id: p.id, name: p.name, refAlbumId: p.refAlbumId, samples: [...p.samples].sort() }))
      : [];
    const refs = [...new Set(pets.map(p => p.refAlbumId).filter(isNonEmptyStr))].filter(a => !albums.includes(a)).sort();
    const watch = [...albums, ...refs];
    const rev = hash(JSON.stringify([kind, albums.map(a => [a, ruleMap[a].ids, ruleMap[a].multi, ruleMap[a].confirm]),
      pets.map(p => [p.id, p.refAlbumId, p.samples]), watch])).slice(0, 32);
    out.push({ kind, rev, albums, rules: ruleMap, watch,
      ...(kind === 'pets' ? { pets, anchor: anchorRow ? parseIds(anchorRow.albums).sort() : [] } : { people: subjects }) });
  }
  return out;
}
function managed(db, owner, albumId) {
  return pairs(db, owner).some(p => p.albums.includes(albumId));
}
function pairKey(p) { return p.source ? JSON.stringify(['family', p.source, p.albums]) : laneKey(p.kind); }
// 家人路径只按「本人可见的相册 ID」投影查询配置：不加载他人完整设置，未共享相册的 ID 不会被取出。
function visibleIn(db, sql, args, albumIds) {
  const ids = [...new Set((albumIds || []).filter(id => typeof id === 'string' && id))];
  if (!ids.length) return [];
  return db.prepare(sql.replace('%IDS%', ids.map(() => '?').join(','))).all(...args, ...ids);
}
// 家人共享识别只使用「单只宠物」且就是这只宠物参考相册的相册：每本相册即一只宠物的身份。
function petAlbumsAmong(db, viewer, albumIds) {
  ensureMigrated(db);
  return visibleIn(db, "SELECT DISTINCT r.owner AS owner, r.album_id AS album FROM photo_album_smart_rules r " +
    "JOIN photo_pet_profiles p ON p.owner = r.owner AND p.ref_album_id = r.album_id AND p.pet_id = json_extract(r.pet_ids, '$[0]') " +
    "WHERE r.match_mode = 'pets' AND r.owner <> '' AND r.owner <> ? AND json_valid(r.pet_ids) AND json_array_length(r.pet_ids) = 1 " +
    "AND r.album_id IN (%IDS%)", [viewer], albumIds);
}
function managedAmong(db, owner, albumIds) {
  const targets = new Set(pairs(db, owner).flatMap(p => p.albums));
  return new Set((albumIds || []).filter(id => targets.has(id)));
}
// 相册列表的自动分类：只按可见相册 ID 投影出它们被所有者设为宠物还是人物相册。
function kindsAmong(db, owner, albumIds) {
  const kinds = new Map();
  for (const p of pairs(db, owner)) for (const id of p.albums) kinds.set(id, p.kind);
  return new Map((albumIds || []).filter(id => kinds.has(id)).map(id => [id, kinds.get(id)]));
}
// 本人通道的人工身份判定按稳定身份存放（pet:<宠物> / neither / keep）；按相册的入册决定另存；家人共享通道沿用旧表。
function feedback(db, owner, p) {
  if (!p) return new Map();
  if (!p.source) {
    return new Map(db.prepare('SELECT asset, choice FROM photo_subject_feedback WHERE owner=? AND kind=?')
      .all(owner, p.kind).map(x => [x.asset, x.choice]));
  }
  return new Map(db.prepare('SELECT asset,choice FROM subject_feedback WHERE owner=? AND pair=?')
    .all(owner, pairKey(p)).map(x => [x.asset, x.choice]));
}
// 按相册的人工决定（已确认加入 / 保留现状），与身份判定分开保存，互不覆盖。
function albumDecisions(db, owner, kind) {
  const out = new Set();
  for (const r of db.prepare('SELECT asset, album FROM photo_subject_album_decisions WHERE owner=? AND kind=?').all(owner, kind)) out.add(`${r.asset}:${r.album}`);
  return out;
}
function autoReceipts(db, owner, kind) {
  const out = new Set();
  for (const r of db.prepare('SELECT asset, album FROM photo_subject_auto_receipts WHERE owner=? AND kind=?').all(owner, kind)) out.add(`${r.asset}:${r.album}`);
  return out;
}
// 某条建议是否已由人工处理（保留、都不是、已确认加入或对该相册保留现状）。
function decided(choice, item, albumSet) {
  return choice === 'keep' || choice === 'neither' || choice === item.to || !!albumSet?.has(`${item.id}:${item.to}`);
}
// 规则是否命中。宠物身份为单只编号或同框编号数组；人物为合格人脸的集合。
function ruleMatches(rule, identity) {
  if (!rule || !Array.isArray(rule.ids) || !rule.ids.length) return false;
  if (Array.isArray(identity)) {
    if (rule.ids.length < 2) return false; // 单宠相册保持原精度：不吸收多猫同框照片。
    return rule.multi === 'all' ? rule.ids.every(id => identity.includes(id)) : rule.ids.some(id => identity.includes(id));
  }
  if (identity instanceof Set) {
    return rule.multi === 'all' ? rule.ids.every(id => identity.has(id)) : rule.ids.some(id => identity.has(id));
  }
  return rule.multi === 'all' ? rule.ids.length === 1 && rule.ids[0] === identity : rule.ids.includes(identity);
}

// 写入一本相册的规则。宠物/人物规则按图库汇总，同图库其他登录别名的旧宠物/人物行一并移除，以免继续接管。
function saveRule(db, { userId, owner = '', albumId, mode, keywords = '', autoAdd = false, maxVisualItems = 48,
  petIds = [], personIds = [], multi = 'any', confirm = true, source = 'user' }, now = Date.now()) {
  const subject = SUBJECT_MODES.includes(mode);
  if (owner) {
    db.prepare("DELETE FROM photo_album_smart_rules WHERE album_id=? AND owner=? AND user_id<>? AND match_mode IN ('pets','people')")
      .run(albumId, owner, String(userId));
  }
  const ids = mode === 'pets' ? petIds : mode === 'people' ? personIds : [];
  const values = [mode, subject ? '' : keywords, subject ? (confirm ? 0 : 1) : (autoAdd ? 1 : 0), maxVisualItems,
    JSON.stringify(mode === 'pets' ? petIds : []), JSON.stringify(mode === 'people' ? personIds : []),
    subject && ids.length > 1 && multi === 'all' ? 'all' : 'any', subject && !confirm ? 0 : 1, owner || ''];
  // 内容完全相同的保存不算修改：保留原更新时间与来源。
  const existing = db.prepare(`SELECT match_mode, keywords, auto_add, max_visual_items, pet_ids, person_ids, multi_match, require_confirm, owner, updated_at
    FROM photo_album_smart_rules WHERE user_id=? AND album_id=?`).get(String(userId), albumId);
  if (existing && [existing.match_mode, existing.keywords, existing.auto_add, existing.max_visual_items, existing.pet_ids,
    existing.person_ids, existing.multi_match, existing.require_confirm, existing.owner].every((v, i) => v === values[i])) {
    return existing.updated_at;
  }
  db.prepare(`INSERT OR REPLACE INTO photo_album_smart_rules
    (user_id, album_id, match_mode, keywords, auto_add, max_visual_items, pet_ids, person_ids, multi_match, require_confirm, owner, updated_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(String(userId), albumId, ...values, now, source === 'legacy' ? 'legacy' : 'user');
  return now;
}
const UNSAFE_NAME = /[<>"'`\\&\u0000-\u001f\u007f]/;
function petName(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (!name || Array.from(name).length > 20 || UNSAFE_NAME.test(name)) fail('宠物名字需为 1–20 个字，且不含特殊符号。', 400);
  return name;
}

// A co-occurrence never implies a wrong album. A duplicate needs only an unlink.
// matches：照片 → 命中的目标序号。只有单一身份的相册（singles，缺省为全部）可作纠错来源，且须唯一。
function plan(matches, albums, present, choices, groupShots = new Set(), meta = null, singles = null) {
  const results = [];
  for (const [id, targets] of matches) {
    const choice = choices.get(id);
    if (choice === 'keep' || choice === 'neither') continue;
    const info = meta?.get?.(id);
    const date = typeof info?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(info.date) ? info.date : '';
    const score = Number.isFinite(info?.score) ? Number(info.score) : null;
    const hit = new Set(targets);
    const wrong = albums.map((_, i) => i).filter(i => albums[i] && !hit.has(i) && present[i]?.has(id) && (!singles || singles.has(i)));
    for (const target of targets) {
      const inTarget = present[target].has(id);
      const inOther = albums.some((album, i) => album && i !== target && present[i]?.has(id));
      const from = targets.length === 1 && !groupShots.has(id) && wrong.length === 1 ? albums[wrong[0]] : null;
      if (inTarget && !from) continue;
      results.push({ ticket: randomUUID(), id, to: albums[target], from, inTarget, inOther,
        action: !from ? 'add' : inTarget ? 'unlink' : 'move', date, score });
    }
  }
  return results;
}

const ACTION_ORDER = { add: 0, move: 1, unlink: 2 };

function compareReviewItems(a, b) {
  const aHasScore = Number.isFinite(a?.score);
  const bHasScore = Number.isFinite(b?.score);
  if (aHasScore && bHasScore && a.score !== b.score) return b.score - a.score;
  if (aHasScore !== bHasScore) return aHasScore ? -1 : 1;
  const aDate = typeof a?.date === 'string' ? a.date : '';
  const bDate = typeof b?.date === 'string' ? b.date : '';
  if (aDate !== bDate) {
    if (!aDate) return 1;
    if (!bDate) return -1;
    return bDate.localeCompare(aDate);
  }
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function buildBatches(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const batchSize = clampBatchSize(options.batchSize);
  const deferred = options.deferred instanceof Map ? options.deferred : new Map();
  const albumOrder = Array.isArray(options.albumOrder) ? options.albumOrder : [];
  const batchMap = options.batchMap instanceof Map ? options.batchMap : null;
  const seenTickets = new Set();
  const groups = new Map();
  for (const item of items) {
    if (!item || typeof item.ticket !== 'string' || !item.ticket || seenTickets.has(item.ticket)) continue;
    seenTickets.add(item.ticket);
    const action = item.action || (!item.from ? 'add' : item.inTarget ? 'unlink' : 'move');
    const groupKey = `${action}:${item.from || ''}:${item.to || ''}`;
    let grp = groups.get(groupKey);
    if (!grp) {
      grp = { groupKey, action, from: item.from || null, to: item.to, inTarget: !!item.inTarget, seenIds: new Set(), items: [] };
      groups.set(groupKey, grp);
    }
    if (grp.seenIds.has(item.id)) continue;
    grp.seenIds.add(item.id);
    grp.items.push(item);
  }
  const rankAlbum = id => {
    const idx = albumOrder.indexOf(id);
    return idx >= 0 ? idx : albumOrder.length;
  };
  const sortedGroups = [...groups.values()].sort((a, b) => {
    const toDiff = rankAlbum(a.to) - rankAlbum(b.to) || String(a.to || '').localeCompare(String(b.to || ''));
    if (toDiff !== 0) return toDiff;
    const actDiff = (ACTION_ORDER[a.action] ?? 9) - (ACTION_ORDER[b.action] ?? 9);
    if (actDiff !== 0) return actDiff;
    return String(a.from || '').localeCompare(String(b.from || ''));
  });
  const allBatches = [];
  const pushBatch = (grp, id, chunk) => {
    const dates = chunk.map(x => x.date).filter(Boolean).sort();
    const deferOrder = deferred.has(id) ? deferred.get(id) : null;
    allBatches.push({
      id,
      groupKey: grp.groupKey,
      action: grp.action,
      to: grp.to,
      from: grp.from,
      inTarget: grp.inTarget,
      count: chunk.length,
      startDate: dates[0] || '',
      endDate: dates[dates.length - 1] || '',
      deferred: deferOrder !== null,
      _deferOrder: deferOrder,
      previewIds: chunk.slice(0, 4).map(x => x.id),
      items: chunk,
    });
  };
  for (const grp of sortedGroups) {
    grp.items.sort(compareReviewItems);
    if (batchMap) {
      const assigned = new Map();
      const unassigned = [];
      for (const item of grp.items) {
        const existingId = batchMap.get(item.ticket);
        if (existingId) {
          let bucket = assigned.get(existingId);
          if (!bucket) { bucket = []; assigned.set(existingId, bucket); }
          bucket.push(item);
        } else {
          unassigned.push(item);
        }
      }
      for (const [id, chunk] of assigned) pushBatch(grp, id, chunk);
      for (let offset = 0; offset < unassigned.length; offset += batchSize) {
        const chunk = unassigned.slice(offset, offset + batchSize);
        const id = hash(`${grp.groupKey}:${chunk[0].ticket}`).slice(0, 12);
        for (const it of chunk) batchMap.set(it.ticket, id);
        pushBatch(grp, id, chunk);
      }
    } else {
      for (let offset = 0; offset < grp.items.length; offset += batchSize) {
        const chunk = grp.items.slice(offset, offset + batchSize);
        const id = hash(`${grp.groupKey}:${chunk[0].ticket}`).slice(0, 12);
        pushBatch(grp, id, chunk);
      }
    }
  }
  const active = allBatches.filter(b => !b.deferred);
  const skipped = allBatches.filter(b => b.deferred).sort((a, b) => a._deferOrder - b._deferOrder);
  return [...active, ...skipped].map(({ _deferOrder, ...batch }) => batch);
}

function summarizeBatch(batch) {
  const { items, ...summary } = batch;
  return summary;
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
// classes：本次识别的宠物数；1 只走单目标识别。返回 照片 → 宠物编号，或同框时的编号数组。
async function runPetWorker(job, records, thumbnail, cache, check, meta, classes, priority) {
  const single = classes === 1;
  if (!petReady()) fail('宠物模型未就绪，请检查本机模型和运行环境。', 503);
  const child = spawn(process.env.PET_PYTHON || 'python3', ['-B', '-u', path.join(petDir,'worker.py'), models, cache], {
    stdio: ['pipe','pipe','ignore'], windowsHide: true,
    env: { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, PYTHONIOENCODING:'utf-8',
      OPENBLAS_NUM_THREADS:'1', OMP_NUM_THREADS:'1', MKL_NUM_THREADS:'1' }
  });
  const closed = new Promise(resolve=>child.once('close',resolve));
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
      if (response.error) fail(response.error === 'training' ? '每只宠物都需要更多不同日期的清晰单只照片作参考。' : '模型处理失败，请检查模型文件。',422);
      return response;
    } finally { clearTimeout(timer); }
  };
  job.stop = () => child.kill();
  try {
    const config = hash(JSON.stringify([job.configFingerprint,job.runtime]));
    const {work,incremental} = await exchange({rows:records,config,single,family:job.kind==='family',full:job.mode==='full',
      ...(classes > 2 ? {classes} : {})});
    if (!Array.isArray(work) || work.some(i=>!Number.isInteger(i) || !records[i]) || new Set(work).size!==work.length) fail('识别队列异常',502);
    job.mode=incremental?'incremental':'full';
    job.total=work.length;
    const refs=work.filter(i=>records[i].label>=0 || records[i].both);
    const candidates=work.filter(i=>records[i].label<0 && !records[i].both);
    const hits=!incremental && candidates.length>1 ? await priority() : new Set();
    check();
    const first=candidates.filter(i=>hits.has(records[i].id));
    const rest=candidates.filter(i=>!hits.has(records[i].id));
    for (const index of [...refs,...first,...rest]) {
      let reply = await exchange({index});
      if (reply.need) reply = await exchange({bytes:await thumbnail(records[index].id)});
      if (job.verify && job.processed % 50 === 49) await job.verify();
      if (!reply.ok) fail('宠物特征提取未完成',502);
      job.processed++;
      if (rest.length && index===first.at(-1)) {
        let preview;
        try { preview=await exchange({preview:true}); }
        catch (err) { err.retryWithoutPreview=true; throw err; }
        if (job.verify) await job.verify();
        check();
        const ids=new Set(first.map(i=>records[i].id));
        job.previewIds=Array.isArray(preview.matches) ? preview.matches
          .filter(x=>Array.isArray(x) && ids.has(x[0]) && Number.isInteger(x[1]) && x[1]>=0 && x[1]<classes)
          .slice(0,4).map(x=>x[0]) : [];
      }
    }
    // 发布结果前再核验一次当前可见范围（家人路径）；变化时任务已被作废并停止。
    if (job.verify) await job.verify();
    // 单目标（家人只共享了一本）只接受第 0 类。
    const { matches } = await exchange(single ? {finish:true,single:true} : {finish:true});
    const known = new Set(records.map(x=>x.id));
    const validIdentity = v => (Number.isInteger(v) && v>=0 && v<classes) ||
      (!single && Array.isArray(v) && v.length>=2 && v.every((k,i)=>Number.isInteger(k) && k>=0 && k<classes && (i===0 || k>v[i-1])));
    if (!Array.isArray(matches) || matches.some(entry => !Array.isArray(entry) || entry.length < 2 || !known.has(entry[0]) || !validIdentity(entry[1]))) fail('模型输出异常',502);
    if (meta) {
      for (const entry of matches) {
        if (entry.length >= 3 && Number.isFinite(entry[2])) {
          const info = meta.get(entry[0]);
          if (info) info.score = Number(entry[2]);
        }
      }
    }
    return new Map(matches.map(([id,i])=>[id,i]));
  } finally { delete job.stop; lines.close(); child.stdin.end(); child.kill(); await closed; }
}

function install(app, deps) {
  const { auth, binding, snapshot, verify, db, get, request, albumIds, ownerOf, add, invalidate, uuid, cacheDir } = deps;
  const petLike = kind => kind === 'pets' || kind === 'family';
  const store = reviewStore(path.join(path.dirname(cacheDir),'album-review-cache'));
  const jobs = store.load();
  const locked = new Set();
  const pending = new Map();
  const active = new Set();
  const pendingUserPurges = new Set();
  function userFeatureRoot(userId) {
    return path.join(cacheDir, featureUserDir(userId));
  }
  function jobFeatureDir(job) {
    // 本人宠物向量只与图库绑定，按迁移前的相册对（无则为空）固定目录，改规则不必重新提取。
    const albumIds = job.kind === 'family' ? (job.scope?.albums || job.targets || []) : (job.anchor || []);
    return path.join(userFeatureRoot(job.userId), featureKey(job.userId, job.owner, job.kind, job.binding, job.source || '', albumIds));
  }
  function removeFeatureDir(job) {
    if (!job || !petLike(job.kind) || !job.binding) return;
    try { fs.rmSync(jobFeatureDir(job), { recursive: true, force: true }); } catch {}
  }
  function removeSharedRefs(job) {
    if (job.kind!=='family') return;
    // 他人的参考特征和共享判定均在此子目录；绝不清除本人的图库向量。
    try { fs.rmSync(path.join(jobFeatureDir(job),'shared-refs'),{recursive:true,force:true}); }
    catch { console.warn('共享参考缓存清理失败'); }
  }
  function removeUserFeatureRoot(userId) {
    if (!userId) return;
    if ([...active].some(j => j.userId === userId)) {
      pendingUserPurges.add(userId);
      return;
    }
    pendingUserPurges.delete(userId);
    try { fs.rmSync(userFeatureRoot(userId), { recursive: true, force: true }); } catch {}
  }
  function pruneUserFeatureDirs(userId, allowedKeys) {
    if (!userId) return;
    const root = userFeatureRoot(userId);
    let entries;
    try {
      if (!fs.existsSync(root)) return;
      entries = fs.readdirSync(root);
    } catch { return; }
    for (const name of entries) {
      if (allowedKeys.has(name)) continue;
      try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch {}
    }
  }
  function discard(job, opts = {}) {
    if (!job || jobs.get(job.key)!==job) return;
    jobs.delete(job.key);
    pending.delete(job.key);
    job.stop?.();
    job.state='revoked';job.items=[];
    store.remove(job.key);
    if (opts.purgeFeatures) {
      if (active.has(job)) job.purgeFeaturesOnExit = true;
      else removeFeatureDir(job);
    } else if (opts.purgeSharedRefs && job.kind==='family') {
      if (active.has(job)) job.purgeSharedRefsOnExit=true;
      else removeSharedRefs(job);
    }
  }
  function purgeUser(userId) {
    if (!userId) return;
    for (const j of [...jobs.values()]) {
      if (j.userId === userId) discard(j, { purgeFeatures: true });
    }
    // 即使旧任务早已过期或停止，解绑/换绑时仍直接回收该用户在持久卷下的全部特征目录。
    removeUserFeatureRoot(userId);
  }
  const valid = id => typeof id === 'string' && uuid.test(id);
  const cleanup = setInterval(() => {
    for (const j of [...jobs.values()]) if (expired(j) && !locked.has(j.owner)) {
      // 票据过期不等于撤权。特征与基线由绑定、可编辑范围和配置单独管理。
      try { discard(j); } catch { console.warn('相册扫描缓存清理失败'); }
    }
  }, 60000);
  cleanup.unref();
  function context(user,row) {
    const snap = snapshot(user,row);
    if (!snap?.immichUserId) fail('未绑定 Immich',412);
    const owner = snap.immichUserId;
    const check = () => { if (!verify(user,snap).ok) fail('云相册账号已变化，请重新进入。'); };
    const read = async url => { check(); const result=await get(url,row.api_key); check(); return result; };
    const send = async (url, opts) => { check();const r=await request(url,row.api_key,opts);check();return r; };
    return {user,owner,row,check,read,send,snap};
  }
  function lane(ctx,kind,source) {
    return {...ctx,kind,key:jobKey(ctx.user.id,ctx.owner,kind,source)};
  }
  function route(method, suffix, action, root = ROOT) {
    app[method](root + suffix, async (req,res) => {
      res.set('Cache-Control','private, no-store');
      try {
        const user = auth(req);
        if (!user) fail('请先登录',401);
        const ctx = context(user,binding(user));
        const kind = req.params.kind;
        if (kind && !['pets','people','family'].includes(kind)) fail('无效的分类',400);
        let source = kind==='family' ? req.body?.source || req.query.source : undefined;
        if (source && typeof source!=='string') fail('无效的共享来源',400);
        // 旧版单通道客户端没有传 source；按实时可编辑共享来源与本人任务并集判定唯一性，多来源拒绝猜测。
        if (kind==='family' && !source) {
          const own = [...jobs.values()].filter(j=>j.userId===user.id && j.owner===ctx.owner && j.kind===kind);
          const liveList = await ctx.read('/api/albums?shared=true');
          const liveEditable = familyPairs(ctx, liveList).filter(p=>p.albums.some(a=>a.canAdd)).map(p=>p.source);
          const candidates = new Set([...liveEditable, ...own.map(j=>j.source).filter(Boolean)]);
          if (candidates.size > 1) fail('存在多个共享来源，请明确指定来源。', 409);
          source = [...candidates][0];
        }
        const result = await action({...lane(ctx,kind,source),req});
        ctx.check(); res.json(result);
      } catch(e) {
        res.status(e.reviewStatus || 502).json({message:e.reviewStatus ? e.message : '未能核实云相册数据，请重试。'});
      }
    });
  }
  const current = ctx => ctx.kind==='family' ? null : pairs(db(),ctx.owner).find(p=>p.kind===ctx.kind);
  // 宠物参考与共享范围由 livePetJob 另行核验。
  function jobFor(ctx) {
    const j = jobs.get(ctx.key);
    if (!j || j.userId!==ctx.user.id || j.owner!==ctx.owner) return null;
    ctx.check();
    if ((petLike(j.kind) && j.runtime!==petRuntime()) || expired(j) || j.binding!==bindingId(ctx.snap) || (j.snap && !verify(ctx.user,j.snap).ok) ||
        (ctx.kind!=='family' && j.rev!==current(ctx)?.rev)) {
      discard(j, { purgeFeatures: j.binding!==bindingId(ctx.snap) }); return null;
    }
    // 进程代次不跨重启持久化。先核对稳定的绑定指纹，再使用本次会话的核验快照。
    if (!j.snap) {
      j.snap=ctx.snap;
      const choices=feedback(db(),ctx.owner,j.scope || current(ctx));
      const albumSet=j.kind==='family' ? null : albumDecisions(db(),ctx.owner,j.kind);
      j.items=j.items.filter(x=>!decided(choices.get(x.id),x,albumSet));
    }
    return j;
  }
  // 本人共享列表中他人拥有、本人是成员的相册；未共享给本人的相册 Immich 不会返回。
  function sharedList(ctx,list) {
    if (!Array.isArray(list)) fail('无法读取共享相册',502);
    return list.filter(a=>valid(a?.id) && ownerOf(a) && ownerOf(a)!==ctx.owner).map(a=>{
      const me = (a.albumUsers||[]).find(u=>u?.user?.id===ctx.owner && String(u.role||'').toLowerCase()!=='owner');
      return {id:a.id, name:a.albumName || '未命名相册', ownerId:ownerOf(a), isMember:!!me,
        canAdd:String(me?.role||'').toLowerCase()==='editor', shared:true, count:a.assetCount, updatedAt:a.updatedAt};
    }).filter(a=>a.isMember);
  }
  // 按单本开放：每位所有者的宠物相册中共享给本人的那一本或两本；rev 与指纹只由本人可见范围与角色决定，不泄露私有配置变化。
  function familyPairs(ctx,list) {
    const visible = sharedList(ctx,list);
    const rows = petAlbumsAmong(db(), ctx.owner, visible.map(a=>a.id));
    return familyShare.visibleSharedPetPairs(rows, visible, ctx.owner).map(p=>{
      const albums=p.albums.map(({id,name,canAdd,count,updatedAt})=>({id,name,canAdd,count,updatedAt,shared:true}));
      const configFingerprint=hash(JSON.stringify([p.rev,albums.map(a=>[a.id,a.name,a.canAdd])]));
      return {source:p.owner,rev:p.rev,albums,configFingerprint};
    });
  }
  async function ensureFamily(ctx,scope) {
    const list=await ctx.read('/api/albums?shared=true');
    const found=familyPairs(ctx,list).find(p=>p.source===scope?.source && p.rev===scope?.rev);
    if (!found || (scope.configFingerprint && found.configFingerprint!==scope.configFingerprint)) fail('家人已调整宠物相册共享，请重新进入。',403);
    const selected=found.albums.filter(a=>a.canAdd);
    if (!selected.length) fail('需要相册所有者开启编辑权限后才能加入。',403);
    return {...found,albums:selected};
  }
  // 写后不能只核对数量：同时发生的一进一出会让旧票据被错误续签。
  async function exactMembersAfterWrite(ctx,job,live,{album,ids,remove}) {
    const slot=(job.watch || job.targets).indexOf(album);
    if (slot<0 || !job.referenceMembers || !ids.length) return null;
    const expected=new Set(job.referenceMembers[slot]);
    for (const id of ids) {
      const key=hash(id);
      if (expected.has(key)!==remove) return null;
      if (remove) expected.delete(key); else expected.add(key);
    }
    if (!live.every((a,i)=>{
      const before=job.albums[i];
      if (i!==slot) return referenceVersion([a])===referenceVersion([before]);
      return a.shared===before.shared && a.name===before.name && a.count===expected.size;
    })) return null;
    const index=await albumIds(album,ctx.row.api_key);
    if (!index.complete || index.ids.size!==expected.size || [...index.ids].some(id=>!expected.has(hash(id)))) return null;
    // 列举期间换版也不续签。
    const after=await selectedFor(ctx,job,current(ctx));
    if (referenceVersion(after)!==referenceVersion(live)) return null;
    return job.referenceMembers.map((members,i)=>i===slot ? [...expected] : members);
  }
  // 先核权、再比对生成票据时的版本，不能先用实时列表覆盖旧参考。
  // change 只由持锁的确认路径传入：允许本次写入的目标按回执增减，其余相册必须不变。
  async function livePetJob(ctx,job,{writing=false,change}={}) {
    if (!job || !petLike(ctx.kind)) return job;
    const busy=()=>!writing && job.state==='ready' && locked.has(ctx.owner);
    if (busy()) fail('有操作正在处理，请稍后再试。');
    const expected=job.referenceVersion;
    try {
      const live=await selectedFor(ctx,job,current(ctx));
      if (jobFor(ctx)!==job || busy() || (expected && expected!==job.referenceVersion)) fail('建议已更新，请刷新。');
      const watch=job.watch || job.targets;
      if (live.length!==watch.length || live.some((a,i)=>a.id!==watch[i])) fail('参考相册已不可用，请重新设置。',403);
      if (job.state==='ready' || job.referenceVersion) {
        const members=change ? await exactMembersAfterWrite(ctx,job,live,change) : job.referenceMembers;
        if (change && jobFor(ctx)!==job) fail('本次扫描已过期。');
        if ((job.state==='ready' && !members) || (!change && referenceVersion(live)!==job.referenceVersion)) {
          discard(job,{purgeSharedRefs:true});
          if (change) return null; // 已确认的操作保留回执；剩余票据和快照立即作废。
          throw Object.assign(new Error('参考相册已变化，请重新扫描。'), {reviewStatus:409, referenceChanged:true});
        }
        if (change) {
          job.referenceMembers=members;
          job.referenceVersion=referenceVersion(live);
          job.needsRecompare=true;
        }
      }
      job.albums=live;
      return job;
    } catch (e) {
      if (e.reviewStatus===403) discard(job, { purgeFeatures: true });
      else if (change && (!e.reviewStatus || e.reviewStatus===502) && jobFor(ctx)===job) {
        // 远端操作已确认，但读不到完整的写后现场：只返回回执，不续签。
        discard(job,{purgeSharedRefs:true});
        return null;
      }
      throw e;
    }
  }
  const checkReferences=(ctx,job)=>livePetJob(ctx,job,{writing:true});
  const afterWrite=(ctx,job,album,ids,remove=false)=>livePetJob(ctx,job,{
    writing:true,change:{album,ids,remove},
  });
  async function albums(ctx) {
    const list = await ctx.read('/api/albums');
    if (!Array.isArray(list)) fail('无法读取相册列表',502);
    return list.filter(a=>valid(a?.id) && ownerOf(a)===ctx.owner)
      .map(a=>({id:a.id, name:a.albumName || '未命名相册', shared:!!a.shared || (a.albumUsers?.length||0)>1, count:a.assetCount, updatedAt:a.updatedAt,
        cover:valid(a.albumThumbnailAssetId) ? a.albumThumbnailAssetId : ''}));
  }
  // 宠物档案对外展示：名字为空（旧版迁移）时用参考相册名补齐并写回。
  function listPets(ctx,own) {
    const out=[];
    for (const pet of petProfiles(db(),ctx.owner)) {
      const ref=own.find(a=>a.id===pet.refAlbumId);
      let name=pet.name;
      if (!name && ref) {
        name=Array.from(ref.name).slice(0,20).join('');
        db().prepare("UPDATE photo_pet_profiles SET name=? WHERE owner=? AND pet_id=? AND name=''").run(name,ctx.owner,pet.id);
      }
      out.push({id:pet.id,name:name || '未命名宠物',refAlbumId:pet.refAlbumId,refAlbumName:ref ? ref.name : '',
        refMissing:!!pet.refAlbumId && !ref,sampleCount:pet.samples.length,
        thumbUrl:ref?.cover ? `/api/family/photos/assets/${ref.cover}/thumbnail?albumId=${encodeURIComponent(ref.id)}` : ''});
    }
    return out;
  }
  async function ensurePair(ctx,pair) {
    const list = await albums(ctx);
    const selected = (pair.watch || pair.albums).map(id=>list.find(a=>a.id===id));
    if (selected.some(a=>!a)) fail('相册已移除或当前账号不是所有者，请重新设置。',403);
    return selected;
  }
  route('get','',async ctx=>{
    const [own,list]=await Promise.all([albums(ctx),ctx.read('/api/albums?shared=true')]);
    const shared=familyPairs(ctx,list), configured=pairs(db(),ctx.owner);
    if (ctx.req.query.auto==='1' || ctx.req.query.force==='1') autoScan(ctx,configured,shared,ctx.req.query.force==='1',own);
    return {albums:own.map(projectAlbum),pairs:configured,pets:listPets(ctx,own),petReady:petReady(),binding:bindingId(ctx.snap),
      shared:shared.map(({source,rev,albums})=>({source,rev,albums:albums.map(projectAlbum)}))};
  });
  // 兼容旧版「两本相册」接口：把一对相册写成两条统一规则（每本一只宠物或一位人物），不再写旧表。
  route('put','/:kind',async ctx=>{
    const body=ctx.req.body || {};
    if (ctx.kind==='family') fail('共享宠物相册由所有者设置。',400);
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const distinct = ids => Array.isArray(ids) && ids.length===2 && ids.every(valid) && ids[0]!==ids[1];
    let named=[];
    if (!body.disable) {
      if (ctx.kind==='pets' && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
      if (!distinct(body.albums) || (ctx.kind==='people' && !distinct(body.people))) fail('请分别选择两个不同的相册和对应身份。',400);
      named=await ensurePair(ctx,{albums:body.albums});
      if (ctx.kind==='people') {
        const raw=await ctx.read('/api/people?size=150&withHidden=false');
        const visible=Array.isArray(raw)?raw:raw?.people;
        if (!Array.isArray(visible) || !body.people.every(id=>visible.some(p=>p.id===id && !p.isHidden && p.name?.trim()))) fail('请选择已命名且可见的人物。',400);
      }
    }
    ctx.check();
    if (locked.has(ctx.owner) || (body.rev || null)!==(current(ctx)?.rev || null)) fail('设置已变化，请重新进入。');
    const conn=db();
    // 只动这一对相册自己的规则：来源仍为旧版（legacy）的同类规则；用户在智能规则里设置或改过的（source='user'）一概不碰。
    const skipped=[];
    if (body.disable!==true && pairs(conn,ctx.owner).some(p=>p.kind!==ctx.kind && p.albums.some(id=>body.albums.includes(id)))) fail('相册不能同时用于人物和宠物。');
    conn.exec('BEGIN IMMEDIATE');
    try {
      if (body.disable===true) {
        removeLegacyRules(conn,ctx.owner,ctx.kind,[]);
      } else {
        const now=Date.now();
        removeLegacyRules(conn,ctx.owner,ctx.kind,body.albums);
        body.albums.forEach((albumId,i)=>{
          if (userOwnsRule(conn,ctx.owner,albumId,[ctx.user.id])) { skipped.push(albumId); return; }
          let petIds=[], personIds=[];
          if (ctx.kind==='pets') {
            const id=legacyPetId(ctx.owner,albumId);
            // 人工建立或改过的档案（source='user'）不被旧版接口重置。
            conn.prepare(`INSERT INTO photo_pet_profiles (owner, pet_id, name, ref_album_id, sample_asset_ids, updated_at, source) VALUES (?, ?, ?, ?, '[]', ?, 'legacy')
              ON CONFLICT(owner, pet_id) DO UPDATE SET ref_album_id=excluded.ref_album_id, updated_at=excluded.updated_at WHERE photo_pet_profiles.source='legacy'`)
              .run(ctx.owner,id,Array.from(named[i]?.name || '').slice(0,20).join(''),albumId,now);
            petIds=[id];
          } else personIds=[body.people[i]];
          saveRule(conn,{userId:ctx.user.id,owner:ctx.owner,albumId,mode:ctx.kind,petIds,personIds,confirm:true,source:'legacy'},now);
        });
      }
      if (ctx.kind==='pets') {
        dropUnusedLegacyPets(conn,ctx.owner);
        const count=petProfiles(conn,ctx.owner).length;
        if (count>MAX_PETS) fail(`最多 ${MAX_PETS} 只宠物，当前 ${count} 只，请先删除不再需要的宠物。`);
      }
      conn.exec('COMMIT');
    } catch (e) { conn.exec('ROLLBACK'); throw e; }
    discard(jobs.get(ctx.key), { purgeFeatures: body.disable === true });invalidate(ctx.user.id,ctx.owner);
    return {ok:true,pair:current(ctx)||null,...(skipped.length ? {skipped} : {})};
  });

  // 宠物档案：每只宠物独立的名字与参考来源（参考相册和/或指定样图），供任意相册的「按宠物」规则选用。
  const PETS_ROOT='/api/family/photos/pet-profiles';
  async function petInput(ctx,body,own,prev) {
    const out={};
    if (!prev || body.name!==undefined) out.name=petName(body.name);
    if (!prev || body.refAlbumId!==undefined) {
      const ref=body.refAlbumId==null ? '' : body.refAlbumId;
      if (ref!=='' && (!valid(ref) || !own.some(a=>a.id===ref))) fail('参考相册不可用，请选择自己的相册。',400);
      out.refAlbumId=ref;
    }
    if (!prev || body.sampleAssetIds!==undefined) {
      const raw=body.sampleAssetIds==null ? [] : body.sampleAssetIds;
      if (!Array.isArray(raw) || raw.length>MAX_SAMPLES || !raw.every(valid)) fail(`样图最多 ${MAX_SAMPLES} 张。`,400);
      out.samples=[...new Set(raw)];
      // 样图必须是本人图库里的有效照片，逐张实时核验。
      for (const id of out.samples.filter(id=>!prev?.samples?.includes(id))) {
        const asset=await ctx.read(`/api/assets/${id}`).catch(e=>{ if (e.reviewStatus) throw e; return null; });
        if (asset?.id!==id || !isPhoto(asset,ctx)) fail('样图不可用：只能选自己图库里的照片。',400);
      }
    }
    const ref=out.refAlbumId!==undefined ? out.refAlbumId : prev?.refAlbumId;
    const samples=out.samples || prev?.samples || [];
    if (!ref && !samples.length) fail('请选择参考相册或样图。',400);
    return out;
  }
  function afterPetChange(ctx) {
    discard(jobs.get(jobKey(ctx.user.id,ctx.owner,'pets')));
    invalidate(ctx.user.id,ctx.owner);
  }
  const sameName=(list,name,except)=>list.some(p=>p.id!==except && (p.name || '').toLowerCase()===name.toLowerCase());
  route('get','',async ctx=>{
    const own=await albums(ctx);
    const lane=pairs(db(),ctx.owner).find(p=>p.kind==='pets') || null;
    return {pets:listPets(ctx,own),albums:own.map(projectAlbum),petReady:petReady(),lane:lane ? {rev:lane.rev,albums:lane.albums} : null};
  },PETS_ROOT);
  route('post','',async ctx=>{
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const own=await albums(ctx);
    const input=await petInput(ctx,ctx.req.body || {},own,null);
    ctx.check();
    const existing=petProfiles(db(),ctx.owner);
    if (existing.length>=MAX_PETS) fail(`最多 ${MAX_PETS} 只宠物。`);
    if (sameName(listPets(ctx,own),input.name)) fail('已有同名宠物。');
    const id='pet-'+randomUUID().replace(/-/g,'').slice(0,20);
    db().prepare("INSERT INTO photo_pet_profiles (owner, pet_id, name, ref_album_id, sample_asset_ids, updated_at, source) VALUES (?, ?, ?, ?, ?, ?, 'user')")
      .run(ctx.owner,id,input.name,input.refAlbumId,JSON.stringify(input.samples),Date.now());
    afterPetChange(ctx);
    return {ok:true,pet:listPets(ctx,own).find(p=>p.id===id)};
  },PETS_ROOT);
  route('put','/:petId',async ctx=>{
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const petId=String(ctx.req.params.petId || '');
    const prev=petProfiles(db(),ctx.owner).find(p=>p.id===petId);
    if (!prev) fail('宠物不存在或已删除。',404);
    const own=await albums(ctx);
    const input=await petInput(ctx,ctx.req.body || {},own,prev);
    ctx.check();
    if (input.name && sameName(listPets(ctx,own),input.name,petId)) fail('已有同名宠物。');
    const next={name:input.name ?? prev.name,ref:input.refAlbumId ?? prev.refAlbumId,samples:input.samples ?? prev.samples};
    db().prepare("UPDATE photo_pet_profiles SET name=?, ref_album_id=?, sample_asset_ids=?, updated_at=?, source='user' WHERE owner=? AND pet_id=?")
      .run(next.name,next.ref,JSON.stringify(next.samples),Date.now(),ctx.owner,petId);
    afterPetChange(ctx);
    return {ok:true,pet:listPets(ctx,own).find(p=>p.id===petId)};
  },PETS_ROOT);
  route('delete','/:petId',async ctx=>{
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const petId=String(ctx.req.params.petId || '');
    const conn=db();
    if (!petProfiles(conn,ctx.owner).some(p=>p.id===petId)) fail('宠物不存在或已删除。',404);
    ctx.check();
    let off=0;
    conn.exec('BEGIN IMMEDIATE');
    try {
      const rows=conn.prepare("SELECT user_id, album_id, pet_ids FROM photo_album_smart_rules WHERE owner=? AND match_mode='pets'").all(ctx.owner);
      for (const r of rows) {
        const ids=parseIds(r.pet_ids);
        if (!ids.includes(petId)) continue;
        // 任何用到这只宠物的规则（包括多宠合集/合照、自动加入）一律关闭，等用户重新确认；绝不静默缩小条件继续加图。
        conn.prepare("UPDATE photo_album_smart_rules SET match_mode='off', pet_ids='[]', auto_add=0, require_confirm=1, updated_at=? WHERE user_id=? AND album_id=?")
          .run(Date.now(),r.user_id,r.album_id);
        off++;
      }
      conn.prepare('DELETE FROM photo_pet_profiles WHERE owner=? AND pet_id=?').run(ctx.owner,petId);
      conn.exec('COMMIT');
    } catch (e) { conn.exec('ROLLBACK'); throw e; }
    afterPetChange(ctx);
    return {ok:true,rulesOff:off};
  },PETS_ROOT);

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
  // 仅作优先级提示，不翻页、不扩大候选集。服务端截断、无索引或超时都不影响完整扫描。
  async function clipPriority(ctx,images,choices) {
    try {
      const r=await ctx.send('/api/search/smart',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({query:'a photo of a pet cat',page:1,size:48}),timeoutMs:1500});
      if (!r.ok) { await r.body?.cancel(); return new Set(); }
      const items=(await r.json())?.assets?.items;
      if (Array.isArray(items)) return new Set(items.slice(0,48)
        .filter(a=>isPhoto(a,ctx) && images.has(a.id) && !choices.has(a.id)).map(a=>a.id));
    } catch { /* 可选的排序通道；调用方在继续前重新核验绑定。 */ }
    return new Set();
  }
  // 人物规则在确认时重新核验：本张照片中按规则要求的人物须有合格人脸。
  function peopleOk(asset,rule) {
    if (!rule) return false;
    return ruleMatches(rule,new Set(rule.ids.filter(id=>eligibleFace(asset,id))));
  }
  async function scan(ctx,pair,job) {
    const family = ctx.kind==='family';
    if (petLike(ctx.kind) && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
    const check=()=>{
      ctx.check();
      if (jobs.get(ctx.key)!==job || (!family && current(ctx)?.rev!==job.rev)) fail('配置已变更，请重新扫描。');
    };
    // 家人路径：目标只含本人可见的相册；只共享了一本时单目标识别，另一本完全不参与。
    // 本人路径：读取全部目标相册及宠物参考相册（watch），目标在前。
    const selected=family ? (await ensureFamily(ctx,job.scope)).albums : await ensurePair(ctx,pair);
    if (petLike(ctx.kind)) job.referenceVersion=referenceVersion(selected);
    const targets=family ? selected.map(a=>a.id) : pair.albums;
    const watch=selected.map(a=>a.id);
    const single=family && targets.length===1;
    const present=[], rows=new Map();
    for (const a of selected) {
      check();const index=await albumIds(a.id,ctx.row.api_key,family ? {rows:true} : undefined);
      if (!index.complete || !Number.isInteger(a.count) || index.ids.size!==a.count) fail('相册索引不完整，未生成建议。请刷新重试。',502);
      present.push(index.ids);
      for (const [id,row] of index.rows || []) rows.set(id,row);
    }
    // 快照仅保存已授权参考册的成员摘要，不记录整个图库或参考图明文 ID。
    if (petLike(ctx.kind)) job.referenceMembers=present.map(ids=>Array.from(ids,hash));
    if (single) present.push(new Set());
    const choices=feedback(db(),ctx.owner,family ? job.scope : pair);
    let matches;
    const groupShots = new Set();
    const itemMeta = new Map();
    // 只有单一身份（一只宠物 / 一位人物）的相册可以作为「纠错」的来源。
    const singles = family ? null : new Set(targets.map((id,i)=>pair.rules[id]?.ids.length===1 ? i : -1).filter(i=>i>=0));
    let own = null;
    if (petLike(ctx.kind)) {
      const images=await search(ctx,{visibility:'timeline'},check);
      for (const [id,item] of await search(ctx,{visibility:'archive'},check)) images.set(id,item);
      if (images.size>maxPhotos) fail('照片数量超出本次扫描上限。',422);
      const records=[];
      // 完整枚举后再核权，worker 只能按本次可见清单回收失效特征。
      await livePetJob(ctx,job);
      let classes, identityOf;
      if (family) {
        classes=single ? 1 : 2;
        // 参考样本只来自共享给本人的相册（经本人密钥读取）；候选只来自本人自己的照片。
        own = new Set(images.keys());
        for (const id of new Set([...present[0],...present[1]])) {
          const row=rows.get(id);
          if (own.has(id) || !row || row.isImage===false) continue;
          const bits=present.map(s=>s.has(id));
          records.push({id,date:row.day,stamp:row.thumbhash,sharedRef:row.ownerId!==ctx.owner,label:bits[0]===bits[1]?-1:bits.indexOf(true),both:bits[0]&&bits[1],confirmed:false});
        }
        for (const [id,item] of images) {
          itemMeta.set(id, { date: item.date || '' });
          const bits=present.map(s=>s.has(id)),choice=choices.get(id);
          const label=choice==='neither'?-2:targets.includes(choice)?targets.indexOf(choice):bits[0]===bits[1]?-1:bits.indexOf(true);
          records.push({...item,label,both:bits[0] && bits[1],confirmed:!!choice && targets.includes(choice)});
        }
        // 家人共享的每本相册是一只宠物的参考；多猫同框结果不进入单宠相册。
        identityOf=k=>Array.isArray(k) ? [] : [k];
      } else {
        // 每只宠物的参考 = 参考相册成员 ∪ 指定样图；确认加入单宠相册的照片记为该宠物。
        const slot=new Map(watch.map((id,i)=>[id,i]));
        const allRefs=pair.pets.map(p=>new Set([...(slot.has(p.refAlbumId) ? present[slot.get(p.refAlbumId)] : []),...p.samples]));
        const used=new Set(targets.flatMap(album=>pair.rules[album]?.ids || []));
        const refDays=allRefs.map(ref=>new Set([...ref].map(id=>images.get(id)?.date).filter(Boolean)).size);
        // 宠物数量超出上限时明确报错，绝不静默只加载前 N 只。
        if (pair.pets.length>MAX_PETS) fail(`已登记 ${pair.pets.length} 只宠物，超过上限 ${MAX_PETS} 只，请先删除不再需要的宠物。`,422);
        // 规则在用的宠物参考明显不足时明确指出是哪一只（日期是否足够由识别进程最终判定）；
        // 未被任何规则使用、参考日期又不足的宠物只是不参与对照。
        pair.pets.forEach((pet,k)=>{
          if (used.has(pet.id) && allRefs[k].size<6) fail(`「${pet.name || '未命名宠物'}」的参考照片太少，请在参考相册里放入至少 6 张不同日期的清晰照片。`,422);
        });
        const keep=pair.pets.map((pet,k)=>used.has(pet.id) || refDays[k]>=6);
        const pets=pair.pets.filter((_,k)=>keep[k]);
        const refs=allRefs.filter((_,k)=>keep[k]);
        classes=pets.length;
        // 人工确认按宠物 ID 记录，改规则、换相册都不会把旧确认解释成另一只宠物。
        const fixed=choice=>typeof choice==='string' && choice.startsWith('pet:') ? pets.findIndex(p=>p.id===choice.slice(4)) : -1;
        for (const [id,item] of images) {
          itemMeta.set(id, { date: item.date || '' });
          const choice=choices.get(id), bits=refs.map(s=>s.has(id)), count=bits.filter(Boolean).length, k=fixed(choice);
          const label=choice==='neither' ? -2 : k>=0 ? k : count===1 ? bits.indexOf(true) : -1;
          records.push({...item,label,both:count>=2,confirmed:k>=0});
        }
        const hitsFor=identity=>targets.map((album,i)=>ruleMatches(pair.rules[album],identity) ? i : -1).filter(i=>i>=0);
        identityOf=v=>hitsFor(Array.isArray(v) ? v.map(k=>pets[k].id) : pets[v].id);
      }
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
      if (family) job.verify=()=>livePetJob(ctx,job);
      const run=priority=>runPetWorker(job,records,thumbnail,jobFeatureDir(job),check,itemMeta,classes,priority);
      let identities;
      try { identities=await run(()=>clipPriority(ctx,images,choices)); }
      catch (err) {
        if (!err.retryWithoutPreview) throw err;
        // 可选预览导致子进程退出：重新核权，复用已完成的特征，仅重试一次普通遍历。
        check();
        if (job.verify) await job.verify();
        job.processed=0;
        identities=await run(()=>new Set());
      }
      await livePetJob(ctx,job);
      matches=new Map();
      for (const [id,identity] of identities) {
        // 同框照片绝不作为从单宠相册「移出」的依据。模型弃权的参考照片也不按参考标签补回。
        if (Array.isArray(identity)) groupShots.add(id);
        const hit=identityOf(identity);
        if (hit.length) matches.set(id,hit);
      }
    } else {
      const people=pair.people;
      const found=[];
      for (const person of people) found.push(await search(ctx,{personIds:[person]},check));
      const ids=new Set(found.flatMap(f=>[...f.keys()]));
      job.total=ids.size;matches=new Map();
      for (const id of ids) {
        check();const asset=await ctx.read(`/api/assets/${id}`);job.processed++;
        if (asset?.id!==id || !isPhoto(asset,ctx)) continue;
        const metaRow = found.map(f=>f.get(id)).find(Boolean);
        itemMeta.set(id, { date: metaRow?.date || String(asset.fileCreatedAt || asset.localDateTime || '').slice(0, 10) });
        if (!Array.isArray(asset.people) || !asset.people.some(p=>p.faces?.length)) { job.skipped++;continue; }
        const seen=people.filter((person,i)=>found[i].has(id));
        const faces=new Set(seen.filter(person=>eligibleFace(asset,person)));
        const hit=targets.map((album,i)=>ruleMatches(pair.rules[album],faces) ? i : -1).filter(i=>i>=0);
        // A second detection or group membership vetoes removal, even if it was edge-filtered.
        if (asset.people.length>1 || asset.people[0].faces.length>1 || seen.length>1) groupShots.add(id);
        if (hit.length) matches.set(id,hit);
      }
    }
    check();
    let items=plan(matches,single ? [targets[0],null] : targets,present,choices,groupShots,itemMeta,singles);
    if (!family) {
      // 自动加入过、之后被用户移出的照片不再自动加回或反复建议。
      const done=autoReceipts(db(),ctx.owner,ctx.kind);
      const handled=albumDecisions(db(),ctx.owner,ctx.kind);
      items=items.filter(x=>!(x.action==='add' && done.has(`${x.id}:${x.to}`)) && !handled.has(`${x.id}:${x.to}`));
    }
    if (family) {
      // 已在模型返回后核权；成员只能建议将自己的照片加入可编辑的共享相册。
      const addable=new Set(selected.filter(a=>a.canAdd).map(a=>a.id));
      items=items.filter(x=>own.has(x.id) && !x.from && !x.inTarget && !x.inOther && addable.has(x.to) && !choices.has(x.id));
    }
    job.items=items;job.targets=targets;job.watch=family ? targets : watch;
    job.albums=selected;job.scannedAt=job.touched=Date.now();
    store.save(job);
    job.state='ready';
  }
  // 「识别后自动加入」的相册：只执行加入（从不移出）。每一批写入前实时复核绑定、规则版本、相册归属和照片资格，
  // 任一项变化即停止，余下照片留作待确认建议。自动加入只记回执，不当作人工身份反馈。
  async function autoApply(ctx,pair,job) {
    if (job.kind==='family' || job.state!=='ready' || !pair?.rules) return;
    const auto=new Set(job.targets.filter(id=>pair.rules[id]?.confirm===false));
    const picks=job.items.filter(x=>x.action==='add' && !x.from && !x.inTarget && auto.has(x.to));
    if (!picks.length) return;
    if (locked.has(ctx.owner)) { job.auto={added:0,failed:0,message:'有操作正在处理，自动加入稍后进行。'}; return; }
    locked.add(ctx.owner);
    job.applying=true;
    let added=0, failed=0, wrote=false, stopped=false;
    const before=job.items;
    const receipt=db().prepare('INSERT OR IGNORE INTO photo_subject_auto_receipts (owner, kind, asset, album, added_at) VALUES (?, ?, ?, ?, ?)');
    try {
      const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
      const byAlbum=new Map();
      for (const x of picks) {
        if (!byAlbum.has(x.to)) byAlbum.set(x.to,[]);
        byAlbum.get(x.to).push(x);
      }
      for (const [album,list] of byAlbum) {
        await checkReferences(ctx,job);check();
        const beforeBatch=async({chunk})=>{
          try {
            ctx.check();
            if (jobFor(ctx)!==job) return false;
            const live=current(ctx);
            const rule=live?.rules?.[album];
            if (!live || live.rev!==job.rev || !rule || rule.confirm!==false) return false;
            if (!(await albums(ctx)).some(a=>a.id===album)) return false;
            for (const id of chunk) {
              const asset=await ctx.read(`/api/assets/${id}`);
              if (asset?.id!==id || !isPhoto(asset,ctx)) return false;
              if (job.kind==='people' && !peopleOk(asset,rule)) return false;
            }
            ctx.check();
            return jobFor(ctx)===job;
          } catch {
            return false; // 读不到实时状态时不写。
          }
        };
        if (!wrote) store.removeStrict(job.key);
        wrote=true;
        const result=await add(album,list.map(x=>x.id),ctx.row.api_key,{beforeBatch});
        check();
        if (result?.stopped) stopped=true;
        const failedIds=new Set(Array.isArray(result?.failedIds)?result.failedIds:[]);
        const index=await albumIds(album,ctx.row.api_key);
        check();
        if (!index.complete) fail('自动加入后未能核实相册内容，请重新扫描。',502);
        const confirmed=list.filter(x=>!failedIds.has(x.id) && index.ids.has(x.id));
        failed+=list.length-confirmed.length;
        const renewed=confirmed.length ? await afterWrite(ctx,job,album,confirmed.map(x=>x.id)) : job;
        const now=Date.now();
        for (const x of confirmed) {
          receipt.run(ctx.owner,job.kind,x.id,album,now);
          removeItem(job,x);
          added++;
        }
        if (!renewed || stopped) break;
      }
      const left=picks.length-added;
      job.auto={added,failed:left,message:stopped ? `规则或照片已变化，已停止自动加入；${left} 张保留为待确认建议。`
        : left ? `${left} 张未能自动加入，已保留为待确认建议。` : ''};
    } catch (e) {
      job.auto={added,failed:picks.length-added,message:e.reviewStatus ? e.message : '自动加入未完成，请重新扫描。'};
      if (wrote && jobs.get(job.key)===job) { job.state='error';job.items=[];job.message='部分自动加入可能已生效，请重新扫描核对。'; }
    } finally {
      delete job.applying;
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
      if (job.state==='error') store.remove(job.key);
      else if (jobs.get(job.key)===job && (job.items!==before || wrote)) store.save(job);
    }
  }
  // 在任何异步 I/O 前占位；手动、自动及重试共用同一个上限：全局两路，宠物一路。
  function capacity(kind) {
    return active.size<2 && (!petLike(kind) || ![...active].some(j=>petLike(j.kind)));
  }
  function drain() {
    for (const [key,{ctx,pair,job}] of pending) {
      if (!capacity(job.kind)) continue;
      pending.delete(key);
      active.add(job);
      setImmediate(async()=>{
        try {
          if (jobs.get(key)!==job) return;
          ctx.check();
          await scan(ctx,pair,job);
          if (jobs.get(key)===job) await autoApply(ctx,pair,job);
        } catch(e) {
          if (jobs.get(key)===job) {
            job.state='error';job.items=[];
            job.message=e.reviewStatus?e.message:'扫描未完成，请检查云相册及模型服务。';
          }
        } finally {
          delete job.verify;
          active.delete(job);
          if (job.purgeFeaturesOnExit) {
            delete job.purgeFeaturesOnExit;
            removeFeatureDir(job);
          } else if (job.purgeSharedRefsOnExit) removeSharedRefs(job);
          if (pendingUserPurges.has(job.userId)) removeUserFeatureRoot(job.userId);
          drain();
        }
      });
    }
  }
  function schedule(ctx,pair,force,{manual=false,mode='incremental',selected}={}) {
    const old=jobFor(ctx);
    const configFingerprint=pair.configFingerprint || hash(JSON.stringify([pair.kind,pair.rev,pair.albums,pair.people]));
    if (old?.configFingerprint===configFingerprint) {
      if (old.state==='scanning') {
        if (mode==='full' && old.mode!=='full') fail('已有扫描正在运行，请稍后再试。',429);
        return;
      }
      // 短时间反复打开探索沿用票据；刷新跳过节流，但不强制全库比对。
      const fresh=!petLike(ctx.kind) || (!old.needsRecompare && Date.now()-old.scannedAt<300000 &&
        selected && old.referenceVersion===referenceVersion(selected));
      if (!force && old.state==='ready' && fresh) return;
    }
    if (manual && !capacity(ctx.kind)) fail('已有扫描正在运行，请稍后再试。',429);
    discard(old,{purgeSharedRefs:selected && old?.referenceVersion!==referenceVersion(selected)});
    const {key,kind,user,owner,snap}=ctx;
    const targets = kind === 'family' ? pair.albums.filter(a=>a.canAdd).map(a=>a.id) : (Array.isArray(pair.albums) ? [...pair.albums] : []);
    const job={key,id:randomUUID(),kind,userId:user.id,owner,snap,binding:bindingId(snap),rev:pair.rev,configFingerprint,
      targets,touched:Date.now(),state:'scanning',processed:0,total:0,skipped:0,items:[],...transient()};
    if (petLike(kind)) { job.mode=mode; job.runtime=petRuntime(); }
    job.watch=kind==='family' ? targets : (Array.isArray(pair.watch) ? [...pair.watch] : [...targets]);
    job.anchor=kind==='pets' && Array.isArray(pair.anchor) ? [...pair.anchor] : [];
    if (kind==='family') {
      job.source=pair.source;
      job.scope={source:pair.source,rev:pair.rev,configFingerprint,albums:targets};
    }
    jobs.set(key,job);
    const {req,...background}=ctx;
    pending.set(key,{ctx:background,pair,job});
    drain();
  }
  function autoScan(ctx,configured,shared,force,own) {
    ctx.check();
    if (locked.has(ctx.owner)) return;
    const currentBinding=bindingId(ctx.snap);
    const editable=shared.filter(p=>p.albums.some(a=>a.canAdd));
    for (const job of [...jobs.values()]) {
      if (job.userId!==ctx.user.id) continue;
      if (job.owner!==ctx.owner || job.binding!==currentBinding) {
        discard(job, { purgeFeatures: true });
        continue;
      }
      if (job.kind==='family' && !editable.some(p=>p.source===job.source && p.configFingerprint===job.configFingerprint)) {
        discard(job, { purgeFeatures: true });
      }
    }
    const petsPair = configured.find(p => p.kind === 'pets');
    const allowedFeatureDirs = new Set([
      ...(petsPair ? [featureKey(ctx.user.id, ctx.owner, 'pets', currentBinding, '', petsPair.anchor || [])] : []),
      ...editable.map(p => featureKey(ctx.user.id, ctx.owner, 'family', currentBinding, p.source, p.albums.filter(a => a.canAdd).map(a => a.id))),
      ...[...active].filter(j => j.userId === ctx.user.id && j.binding).map(j => featureKey(j.userId, j.owner, j.kind, j.binding, j.source || '', j.kind === 'family' ? (j.scope?.albums || j.targets || []) : (j.anchor || []))),
    ]);
    pruneUserFeatureDirs(ctx.user.id, allowedFeatureDirs);
    for (const p of editable) schedule(lane(ctx,'family',p.source),p,force,{selected:p.albums.filter(a=>a.canAdd)});
    for (const p of configured) schedule(lane(ctx,p.kind),p,force,{selected:own && (p.watch || p.albums).map(id=>own.find(a=>a.id===id))});
  }
  route('post','/:kind/scan',async ctx=>{
    const body=ctx.req.body||{};
    if (petLike(ctx.kind) && !petReady()) fail('宠物模型未就绪，请先安装本机模型。',503);
    let pair=current(ctx);
    if (ctx.kind==='family') {
      try {
        pair=await ensureFamily(ctx,{source:body.source,rev:body.rev});
      } catch (e) {
        if (e.reviewStatus===403) await livePetJob(ctx,jobFor(ctx)).catch(()=>{});
        throw e;
      }
    } else if (!pair || pair.rev!==body.rev) fail('请先设置要整理的相册。');
    if (locked.has(ctx.owner)) fail('请等待本次操作完成。');
    if (body.mode!==undefined && !['incremental','full'].includes(body.mode)) fail('无效的扫描模式',400);
    schedule(ctx,pair,true,{manual:true,mode:body.mode});
    return {ok:true};
  });
  function viewItemsFor(job, view) {
    const selected = view === 'fix' ? 'fix' : 'add';
    const additions = job.items.filter(x => !x.from);
    const fixes = job.items.filter(x => x.from);
    return { selected, additions, fixes, list: selected === 'fix' ? fixes : additions };
  }
  function batchMapFor(job, view, batchSize) {
    const key = `${view}:${batchSize}`;
    let map = job.batchMaps.get(key);
    if (!map) {
      map = new Map();
      job.batchMaps.set(key, map);
    }
    return map;
  }
  function deferredFor(job, view, batchSize) {
    const key = `${view}:${batchSize}`;
    let map = job.deferred.get(key);
    if (!map) {
      map = new Map();
      job.deferred.set(key, map);
    }
    return map;
  }
  function pruneDeferred(deferredMap, batches) {
    if (!deferredMap) return;
    const live = new Set(batches.map(b => b.id));
    for (const id of [...deferredMap.keys()]) if (!live.has(id)) deferredMap.delete(id);
  }
  function recordCompletedRequest(job, reqKey, payload) {
    if (!reqKey) return;
    job.completedRequests.set(reqKey, payload);
    if (job.completedRequests.size > MAX_COMPLETED_REQUESTS) {
      const oldest = job.completedRequests.keys().next().value;
      if (oldest !== undefined) job.completedRequests.delete(oldest);
    }
  }
  route('get','/:kind/status',async ctx=>{
    const pendingJob=jobFor(ctx);
    // 自动加入进行中：仍按「识别中」展示，结束后再给出建议批次。
    if (pendingJob?.applying) return {state:'scanning',applying:true,jobId:pendingJob.id,processed:pendingJob.processed,total:pendingJob.total,
      mode:pendingJob.mode,queued:false};
    const job=await livePetJob(ctx,pendingJob);
    if (!job) return {state:'idle'};
    job.touched=Date.now();
    const {state,processed,total,skipped,message}=job;
    const {selected,additions,fixes,list}=viewItemsFor(job,ctx.req.query.view);
    const batchSize=clampBatchSize(ctx.req.query.batchSize);
    const offset=Math.max(0,Math.min(Number.parseInt(ctx.req.query.offset,10)||0,Math.floor(Math.max(0,list.length-1)/LEGACY_PAGE)*LEGACY_PAGE));
    const albumOrder=(job.albums||[]).map(a=>a.id);
    const deferredMap=deferredFor(job,selected,batchSize);
    const batches=state==='ready'?buildBatches(list,{batchSize,deferred:deferredMap,albumOrder,batchMap:batchMapFor(job,selected,batchSize)}):[];
    pruneDeferred(deferredMap,batches);
    const requestedBatch=typeof ctx.req.query.batch==='string'?ctx.req.query.batch.trim():'';
    const requestedIdx=requestedBatch?batches.findIndex(b=>b.id===requestedBatch):-1;
    const batchIndex=requestedIdx>=0?requestedIdx:0;
    const activeBatch=batches[batchIndex]||null;
    return {
      state,jobId:job.id,processed,total,skipped,message,scannedAt:job.scannedAt,queued:pending.has(job.key),auto:job.auto,
      mode:job.mode,previewIds:state==='scanning' ? job.previewIds : undefined,
      counts:{add:additions.length,fix:fixes.length},
      offset,batchSize,batchIndex,
      totalBatches:batches.length,
      remainingBatches:Math.max(0,batches.length-1),
      remainingItems:list.length,
      otherBatchItems:Math.max(0,list.length-(activeBatch?activeBatch.count:0)),
      albums:job.albums?.map(projectAlbum),
      ...(job.source ? {source:job.source,rev:job.rev} : {}),
      batches:batches.map(summarizeBatch),
      activeBatch,
      items:list.slice(offset,offset+LEGACY_PAGE),
      more:offset+LEGACY_PAGE<list.length
    };
  });
  route('post','/:kind/stop',ctx=>{
    const job=jobFor(ctx);
    const wantedId=typeof ctx.req.body?.jobId==='string' && ctx.req.body.jobId ? ctx.req.body.jobId : '';
    if (job?.state==='scanning' && (!wantedId || job.id===wantedId)) discard(job);
    return {ok:true};
  });
  route('post','/:kind/batch-skip',async ctx=>{
    const job=await livePetJob(ctx,jobFor(ctx));
    if (!job || job.state!=='ready' || locked.has(ctx.owner)) fail('当前批次已变化，请刷新。');
    const body=ctx.req.body||{};
    const {selected,list}=viewItemsFor(job,body.view);
    const batchSize=clampBatchSize(body.batchSize);
    const batchId=typeof body.batchId==='string'?body.batchId.trim():'';
    if (!batchId) fail('缺少批次标识。',400);
    const albumOrder=(job.albums||[]).map(a=>a.id);
    const bMap=batchMapFor(job,selected,batchSize);
    const deferredMap=deferredFor(job,selected,batchSize);
    const batches=buildBatches(list,{batchSize,deferred:deferredMap,albumOrder,batchMap:bMap});
    if (!batches.some(b=>b.id===batchId)) fail('当前批次已变化，请刷新。');
    job.touched=Date.now();
    if (batches.length<=1) return {ok:true,nextBatchId:batchId,totalBatches:batches.length,cycled:false};
    deferredMap.set(batchId,++job.deferSeq);
    let cycled=false;
    if (batches.every(b=>deferredMap.has(b.id))) {
      cycled=true;
      deferredMap.clear();
      deferredMap.set(batchId,++job.deferSeq);
    }
    const nextBatches=buildBatches(list,{batchSize,deferred:deferredMap,albumOrder,batchMap:bMap});
    pruneDeferred(deferredMap,nextBatches);
    return {ok:true,nextBatchId:nextBatches[0]?.id||null,totalBatches:nextBatches.length,cycled};
  });

  function applyFeedbackAndRemove(ctx, job, pair, item, action) {
    let choice;
    if (job.kind==='family') {
      choice = action === item.action ? item.to : action;
      db().prepare('INSERT OR REPLACE INTO subject_feedback(owner,pair,asset,choice) VALUES(?,?,?,?)')
        .run(ctx.owner, pairKey(job.scope || pair), item.id, choice);
    } else {
      // 身份判定（pet:<宠物> / 都不是）与按相册的入册决定（已加入 / 保留现状）分开保存：
      // 确认加入多宠合集只记入册，绝不覆写已有的单宠身份。
      const now = Date.now();
      const ids = pair?.rules?.[item.to]?.ids;
      const identity = action === 'neither' ? 'neither'
        : action === item.action && job.kind==='pets' && Array.isArray(ids) && ids.length===1 ? `pet:${ids[0]}` : null;
      if (identity) {
        db().prepare(`INSERT INTO photo_subject_feedback (owner, kind, asset, choice, source, updated_at) VALUES (?, ?, ?, ?, 'user', ?)
          ON CONFLICT(owner, kind, asset) DO UPDATE SET choice=excluded.choice, source='user', updated_at=excluded.updated_at`)
          .run(ctx.owner, job.kind, item.id, identity, now);
      }
      if (action !== 'neither') {
        db().prepare(`INSERT INTO photo_subject_album_decisions (owner, kind, asset, album, choice, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(owner, kind, asset, album) DO UPDATE SET choice=excluded.choice, updated_at=excluded.updated_at`)
          .run(ctx.owner, job.kind, item.id, item.to, action === item.action ? 'added' : 'keep', now);
      }
      choice = identity || action;
    }
    if (choice==='neither') job.needsRecompare=true;
    removeItem(job, item, job.kind==='family' ? action !== item.action : action === 'neither');
  }
  function removeItem(job, item, dropAll=false) {
    job.items = job.items.filter(x => x.ticket !== item.ticket && (!dropAll || x.id !== item.id));
    if (!dropAll) for (const pending of job.items) if (pending.id === item.id && pending.to !== item.to) pending.inOther = true;
  }

  // 家人路径的相册核验：只核对本人可见的那几本，目标必须可编辑，只允许加入。
  async function selectedFor(ctx,job,pair) {
    return ctx.kind==='family' ? (await ensureFamily(ctx,job.scope)).albums : ensurePair(ctx,pair);
  }
  async function decisionAlbums(ctx,job,pair) {
    // 宠物在取得票据时已实时核验，写入前再核验；人物仍沿用原来的相册元数据检查。
    if (petLike(ctx.kind)) return job.albums;
    const selected=await ensurePair(ctx,pair);
    if (selected.length!==job.albums.length || selected.some((a,i)=>a.id!==job.albums[i].id || a.name!==job.albums[i].name || a.shared!==job.albums[i].shared)) fail('相册名称或共享状态已改变，请重新扫描。');
    return selected;
  }
  function familyAddOnly(ctx,selected,item,isApply) {
    if (ctx.kind!=='family' || !isApply) return;
    if (item.action!=='add' || item.from) fail('共享相册只支持加入自己的照片。',400);
    if (!selected.find(a=>a.id===item.to)?.canAdd) fail('需要相册所有者开启编辑权限后才能加入。',403);
  }

  route('post','/:kind/batch-decide',async ctx=>{
    const body=ctx.req.body||{};
    const job=await livePetJob(ctx,jobFor(ctx)), pair=ctx.kind==='family' ? job?.scope : current(ctx);
    if (!job || job.state!=='ready' || !pair) fail('本批建议已变化，请刷新。');
    if (locked.has(ctx.owner)) fail('有操作正在处理，请稍后再试。');
    const reqKey=typeof body.requestId==='string' && body.requestId.trim() ? body.requestId.trim().slice(0,128) : '';
    if (reqKey && job.completedRequests.has(reqKey)) {
      return {...job.completedRequests.get(reqKey), idempotent:true};
    }
    const rawDecisions=body.decisions;
    if (!Array.isArray(rawDecisions) || rawDecisions.length===0 || rawDecisions.length>MAX_BATCH_SIZE) {
      fail(`单批最多处理 ${MAX_BATCH_SIZE} 张照片。`,400);
    }
    const seenTickets=new Set();
    const seenAssets=new Set();
    const entries=[];
    for (const d of rawDecisions) {
      const ticket=typeof d?.ticket==='string'?d.ticket.trim():'';
      const action=typeof d?.action==='string'?d.action.trim():'';
      if (!ticket || !action || seenTickets.has(ticket)) fail('批次提交参数无效或包含重复条目。',400);
      seenTickets.add(ticket);
      const item=job.items.find(x=>x.ticket===ticket);
      if (!item) fail('本批建议已变化，请刷新。');
      if (seenAssets.has(item.id)) fail('同一张照片不能在单批内重复提交。',400);
      seenAssets.add(item.id);
      if (![item.action,'keep',...(petLike(ctx.kind)?['neither']:[])].includes(action)) fail('请确认具体操作。',400);
      entries.push({item,action});
    }
    locked.add(ctx.owner);
    let wrote=false;
    let ambiguousWrite=false;
    const before=job.items;
    const failed=[];
    let applied=0, kept=0, neither=0;
    const completed=new Set();
    const stoppedReceipt=(addedOnly=null)=>{
      const message='参考相册已变化，请重新扫描。';
      const remaining=entries.filter(({item})=>!completed.has(item.ticket)).map(({item})=>({
        ticket:item.ticket,id:item.id,message:item===addedOnly?'已加入目标相册，未移出原相册。':message,
      }));
      return {ok:true,rescanRequired:true,message,applied,kept,neither,partial:remaining.length>0,
        failed:remaining,retryBatchId:null,counts:{add:0,fix:0}};
    };
    const markWriting = () => {
      // 首次远端写入前必须确认旧磁盘快照已删除（fail-closed），避免远端成功与本地反馈提交之间崩溃后重启恢复旧建议。
      if (!wrote) store.removeStrict(job.key);
      wrote = true;
    };
    const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
    const contains=async assetId=>{
      const list=await ctx.read(`/api/albums?assetId=${assetId}`);
      if (!Array.isArray(list) || list.some(a=>!valid(a?.id))) fail('无法确认照片归属。',502);
      return new Set(list.map(a=>a.id));
    };
    const targets=job.targets || pair.albums;
    let liveAlbums=null;
    const validatePair=async()=>{
      liveAlbums=await decisionAlbums(ctx,job,pair);
      check();
    };
    const validateAsset=async(item,isApply)=>{
      familyAddOnly(ctx,liveAlbums,item,isApply);
      const asset=await ctx.read(`/api/assets/${item.id}`);
      if (asset?.id!==item.id || !isPhoto(asset,ctx)) fail('照片不可用，请重新扫描。');
      if (ctx.kind==='people' && isApply && (!peopleOk(asset,pair.rules?.[item.to]) ||
          (item.from && (asset.people.length!==1 || asset.people[0].faces.length!==1)))) fail('人物分组已变化，请重新扫描。');
      check();
    };
    try {
      await validatePair();
      const addGroups=new Map();
      const moveOrUnlink=[];
      const feedbackOnly=[];
      for (const entry of entries) {
        if (entry.action!==entry.item.action) feedbackOnly.push(entry);
        else if (!entry.item.from && !entry.item.inTarget) {
          let list=addGroups.get(entry.item.to);
          if (!list) { list=[]; addGroups.set(entry.item.to,list); }
          list.push(entry);
        } else moveOrUnlink.push(entry);
      }

      for (const [toAlbum, groupEntries] of addGroups) {
        const ready=[];
        for (const entry of groupEntries) {
          try {
            await validateAsset(entry.item,true);
            const was=await contains(entry.item.id);check();
            const inOther=targets.some(id=>id!==entry.item.to && was.has(id));
            if (was.has(entry.item.to)!==entry.item.inTarget || inOther!==entry.item.inOther) fail('照片归属已变化，请重新扫描。');
            ready.push(entry);
          } catch(e) {
            if (!e.reviewStatus) throw e;
            failed.push({ticket:entry.item.ticket,id:entry.item.id,message:e.message,status:e.reviewStatus});
          }
        }
        if (ready.length>0) {
          await checkReferences(ctx,job);
          markWriting();
          ambiguousWrite=true;
          const ids=ready.map(e=>e.item.id);
          const receipt=await add(toAlbum,ids,ctx.row.api_key);
          check();
          const failedIds=new Set(Array.isArray(receipt?.failedIds)?receipt.failedIds:[]);
          const accounted=(Number(receipt?.added)||0)+(Number(receipt?.duplicates)||0)+failedIds.size;
          const receiptValid=accounted===ids.length && (!receipt?.failedCount || receipt.failedCount===failedIds.size);
          if (!receiptValid) {
            fail(receipt?.errorMessage||'加入未确认，请重新扫描。',502);
          }
          const confirmed=[];
          for (const entry of ready) {
            if (failedIds.has(entry.item.id)) {
              failed.push({ticket:entry.item.ticket,id:entry.item.id,message:receipt.errorMessage||'加入未确认，请重试。',status:502});
              continue;
            }
            const after=await contains(entry.item.id);check();
            if (!after.has(toAlbum)) {
              fail('变更未完全确认，请重新扫描。',502);
            }
            confirmed.push(entry);
          }
          const renewed=confirmed.length ? await afterWrite(ctx,job,toAlbum,confirmed.map(e=>e.item.id)) : await checkReferences(ctx,job);
          for (const entry of confirmed) {
            applyFeedbackAndRemove(ctx,job,pair,entry.item,entry.action);
            completed.add(entry.item.ticket);
            applied++;
          }
          ambiguousWrite=false;
          if (!renewed) return stoppedReceipt();
        }
      }

      for (const entry of moveOrUnlink) {
        const {item,action}=entry;
        try {
          await validateAsset(item,true);
          const was=await contains(item.id);check();
          const inOther=targets.some(id=>id!==item.to && was.has(id));
          if (was.has(item.to)!==item.inTarget || inOther!==item.inOther) fail('照片归属已变化，请重新扫描。');
        } catch(e) {
          if (!e.reviewStatus) throw e;
          failed.push({ticket:item.ticket,id:item.id,message:e.message,status:e.reviewStatus});
          continue;
        }
        if (!item.inTarget) {
          await checkReferences(ctx,job);
          markWriting();
          ambiguousWrite=true;
          const receipt=await add(item.to,[item.id],ctx.row.api_key);
          check();
          const explicitFail = receipt && receipt.allFailed === true && receipt.added === 0 && receipt.duplicates === 0;
          if (explicitFail) {
            ambiguousWrite=false;
            failed.push({ticket:item.ticket,id:item.id,message:'加入未确认，未移出原相册，请重试。',status:502});
            continue;
          }
          if (receipt.failedCount || receipt.added+receipt.duplicates!==1) {
            fail('加入未确认，未移出原相册，请重新扫描。',502);
          }
          if (!await afterWrite(ctx,job,item.to,[item.id])) return stoppedReceipt(item);
        }
        ambiguousWrite=true;
        await validatePair();
        await validateAsset(item,true);
        const now=await contains(item.id);check();
        if (!now.has(item.to) || !now.has(item.from)) {
          fail('未确认两册归属，已停止移出，请重新扫描。');
        }
        await checkReferences(ctx,job);
        markWriting();
        const res=await ctx.send(`/api/albums/${item.from}/assets`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[item.id]}),timeoutMs:20000});
        if (!res.ok) {
          fail('目标相册已包含照片，移出未确认，请重新扫描。',502);
        }
        await res.body?.cancel();
        const after=await contains(item.id);check();
        if (!after.has(item.to) || after.has(item.from)) {
          fail('变更未完全确认，请重新扫描。');
        }
        const renewed=await afterWrite(ctx,job,item.from,[item.id],true);
        applyFeedbackAndRemove(ctx,job,pair,item,action);
        completed.add(item.ticket);
        applied++;
        ambiguousWrite=false;
        if (!renewed) return stoppedReceipt();
      }

      const verifiedFeedback=[];
      for (const entry of feedbackOnly) {
        try {
          await validateAsset(entry.item,false);
          verifiedFeedback.push(entry);
        } catch(e) {
          if (!e.reviewStatus) throw e;
          failed.push({ticket:entry.item.ticket,id:entry.item.id,message:e.message,status:e.reviewStatus});
        }
      }
      if (verifiedFeedback.length) await checkReferences(ctx,job);
      for (const entry of verifiedFeedback) {
        applyFeedbackAndRemove(ctx,job,pair,entry.item,entry.action);
        if (entry.action==='neither') neither++; else kept++;
      }

      job.touched=Date.now();
      const succeeded=applied+kept+neither;
      if (succeeded===0 && failed.length>0) {
        fail(failed[0].message, failed[0].status || 409);
      }
      const counts={add:job.items.filter(x=>!x.from).length,fix:job.items.filter(x=>x.from).length};
      let retryBatchId=null;
      if (failed.length>0) {
        const failedSample=failed[0];
        const sampleItem=job.items.find(x=>x.ticket===failedSample.ticket);
        if (sampleItem) {
          const sampleView=sampleItem.from?'fix':'add';
          const bSize=clampBatchSize(body.batchSize);
          const bMap=batchMapFor(job,sampleView,bSize);
          retryBatchId=bMap.get(sampleItem.ticket) || (typeof body.batchId==='string' && body.batchId.trim() ? body.batchId.trim() : null);
        }
      }
      const payload={
        ok:true,
        partial:failed.length>0,
        applied,kept,neither,
        retryBatchId,
        failed:failed.map(({ticket,id,message})=>({ticket,id,message})),
        counts
      };
      recordCompletedRequest(job,reqKey,payload);
      return payload;
    } catch(e) {
      // 仅参考换版可保留已确认的回执，不吞掉撤权、换绑或其他冲突。
      if (applied>0 && e.reviewStatus===409 && e.referenceChanged===true) return stoppedReceipt();
      if (ambiguousWrite) { job.state='error';job.items=[];job.message='部分操作可能已生效，请重新扫描核对。'; }
      throw e;
    } finally {
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
      if (job.state==='error') store.remove(job.key);
      else if (jobs.get(job.key)===job && (job.items!==before || wrote)) store.save(job);
    }
  });

  route('post','/:kind/decide',async ctx=>{
    const {ticket,action}=ctx.req.body||{};
    const job=await livePetJob(ctx,jobFor(ctx)), pair=ctx.kind==='family' ? job?.scope : current(ctx);
    const targets=job?.targets || pair?.albums || [];
    const item=job?.items.find(x=>x.ticket===ticket);
    if (!item || job.state!=='ready' || locked.has(ctx.owner)) fail('这条建议已变化，请刷新。');
    if (![item.action,'keep',...(petLike(ctx.kind)?['neither']:[])].includes(action)) fail('请确认具体操作。',400);
    locked.add(ctx.owner);
    let wrote=false;
    const check=()=>{ctx.check();if(jobFor(ctx)!==job)fail('本次扫描已过期。');};
    const contains=async()=>{
      const list=await ctx.read(`/api/albums?assetId=${item.id}`);
      if (!Array.isArray(list) || list.some(a=>!valid(a?.id))) fail('无法确认照片归属。',502);
      return new Set(list.map(a=>a.id));
    };
    const validate=async()=>{
      const selected=await decisionAlbums(ctx,job,pair);
      familyAddOnly(ctx,selected,item,action===item.action);
      const asset=await ctx.read(`/api/assets/${item.id}`);
      if (asset?.id!==item.id || !isPhoto(asset,ctx)) fail('照片不可用，请重新扫描。');
      if (ctx.kind==='people' && action===item.action && (!peopleOk(asset,pair.rules?.[item.to]) ||
          (item.from && (asset.people.length!==1 || asset.people[0].faces.length!==1)))) fail('人物分组已变化，请重新扫描。');
      check();
    };
    try {
      await validate();
      if (action===item.action) {
        const was=await contains();check();
        const inOther=targets.some(id=>id!==item.to && was.has(id));
        if (was.has(item.to)!==item.inTarget || inOther!==item.inOther) fail('照片归属已变化，请重新扫描。');
        if (!item.inTarget) {
          await checkReferences(ctx,job);
          if (!wrote) store.removeStrict(job.key);
          wrote=true;
          const receipt=await add(item.to,[item.id],ctx.row.api_key);
          if (receipt.failedCount || receipt.added+receipt.duplicates!==1) fail('加入未确认，未移出原相册，请重新扫描。',502);
          if (item.from && !await afterWrite(ctx,job,item.to,[item.id])) {
            return {ok:false,added:true,rescanRequired:true,message:'已加入目标相册，参考已变化，未移出原相册。'};
          }
        }
        if (item.from) {
          await validate();const now=await contains();check();
          if (!now.has(item.to) || !now.has(item.from)) fail('未确认两册归属，已停止移出，请重新扫描。');
          await checkReferences(ctx,job);
          if (!wrote) store.removeStrict(job.key);
          wrote=true;
          const res=await ctx.send(`/api/albums/${item.from}/assets`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[item.id]}),timeoutMs:20000});
          if (!res.ok) fail('目标相册已包含照片，移出未确认，请重新扫描。',502);
          await res.body?.cancel();
        }
        const after=await contains();check();
        if (!after.has(item.to) || (item.from && after.has(item.from))) fail('变更未完全确认，请重新扫描。');
      }
      const renewed=wrote ? await afterWrite(ctx,job,item.from || item.to,[item.id],!!item.from) : await checkReferences(ctx,job);
      if (renewed) check();
      applyFeedbackAndRemove(ctx,job,pair,item,action);
      if (!renewed) return {ok:true,rescanRequired:true,message:'已完成，参考相册已变化，请重新扫描。'};
      store.save(job);
      return {ok:true};
    } catch(e) {
      if (wrote) { job.state='error';job.items=[];job.message='部分操作可能已生效，请重新扫描核对。';store.remove(job.key); }
      throw e;
    } finally {
      locked.delete(ctx.owner);
      if (wrote) invalidate(ctx.user.id,ctx.owner);
    }
  });
  const scheduleReviews = async (user,row,list,force)=>{
    const ctx=context(user,row);
    const own=pairs(db(),ctx.owner).some(p=>p.kind==='pets') ? await albums(ctx) : [];
    autoScan(ctx,pairs(db(),ctx.owner),familyPairs(ctx,list),force,own);
  };
  scheduleReviews.purgeUser = purgeUser;
  return scheduleReviews;
}
module.exports={install,init,migrateLegacyPairs,MAX_TARGETS,petReady,petRuntime,reviewStore,jobKey,featureUserDir,featureKey,managed,managedAmong,kindsAmong,
  plan,buildBatches,eligibleFace,pairs,petProfiles,saveRule,ruleMatches,laneKey,legacyPetId,SUBJECT_MODES,DEFAULT_BATCH_SIZE,MAX_BATCH_SIZE};
