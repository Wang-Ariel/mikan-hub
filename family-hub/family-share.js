"use strict";

// 家庭共享：只读视角工具。所有候选都必须来自当前成员自己的 Immich 密钥能看到的相册，
// 他人未共享的相册、照片和人物名称不会进入这里的任何输入，也就无法出现在输出中。
const { createHash } = require("node:crypto");

const DAY = 24 * 3600 * 1000;
const TRIP_TOLERANCE_DAYS = 2;
const NEAR_KM = 80;

function dayNum(value) {
  const s = String(value || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) ? Math.round(t / DAY) : NaN;
}

function norm(text) {
  return String(text || "").trim().toLowerCase();
}

function finite(value) {
  const n = typeof value === "number" ? value : value == null || value === "" ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
}

// Timeline bucket 既可能是对象数组，也可能是按列存储的对象。统一成行，供相册画像与索引共用。
function bucketRows(raw) {
  const rows = [];
  const push = (r) => {
    const id = typeof r.id === "string" ? r.id.trim() : "";
    if (!id || r.isTrashed === true) return;
    const lat = finite(r.latitude);
    const lon = finite(r.longitude);
    rows.push({
      id,
      ownerId: typeof r.ownerId === "string" ? r.ownerId.trim() : "",
      day: String(r.fileCreatedAt || r.localDateTime || "").slice(0, 10),
      isImage: typeof r.isImage === "boolean" ? r.isImage : r.type ? String(r.type).toUpperCase() !== "VIDEO" : null,
      city: typeof r.city === "string" ? r.city.trim() : "",
      country: typeof r.country === "string" ? r.country.trim() : "",
      lat: lat !== null && Math.abs(lat) <= 90 ? lat : null,
      lon: lon !== null && Math.abs(lon) <= 180 ? lon : null,
      thumbhash: typeof r.thumbhash === "string" && r.thumbhash ? r.thumbhash : "",
    });
  };
  if (Array.isArray(raw)) {
    for (const r of raw) if (r && typeof r === "object") push(r);
  } else if (raw && typeof raw === "object" && Array.isArray(raw.id)) {
    const col = (k, i) => (Array.isArray(raw[k]) ? raw[k][i] : undefined);
    for (let i = 0; i < raw.id.length; i++) {
      push({
        id: raw.id[i], ownerId: col("ownerId", i), isTrashed: col("isTrashed", i), isImage: col("isImage", i),
        fileCreatedAt: col("fileCreatedAt", i), localDateTime: col("localDateTime", i),
        city: col("city", i), country: col("country", i), latitude: col("latitude", i),
        longitude: col("longitude", i), thumbhash: col("thumbhash", i),
      });
    }
  }
  return rows;
}

function emptyProfile() {
  return { days: new Set(), countries: new Map(), cities: new Map(), points: [], thumbhashes: new Set(), owners: new Map() };
}

function addToProfile(profile, row) {
  const d = dayNum(row.day);
  if (Number.isFinite(d)) profile.days.add(d);
  const bump = (map, key) => { if (key) map.set(key, (map.get(key) || 0) + 1); };
  bump(profile.countries, norm(row.country));
  bump(profile.cities, norm(row.city));
  bump(profile.owners, row.ownerId);
  if (row.lat !== null && row.lon !== null && profile.points.length < 400) profile.points.push([row.lat, row.lon]);
  if (row.thumbhash) profile.thumbhashes.add(row.thumbhash);
  return profile;
}

// 相册标题中的年月（如「2026-10 某国」「2026年10月」）只用来放宽日期窗口，不单独成为匹配依据。
function nameMonthWindows(name) {
  const out = [];
  const re = /(20\d{2}|19\d{2})\s*(?:[-./_]|年)\s*(\d{1,2})(?!\d)/g;
  let m;
  while ((m = re.exec(String(name || "")))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) continue;
    const start = Math.round(Date.UTC(y, mo - 1, 1) / DAY);
    const end = Math.round(Date.UTC(y, mo, 0) / DAY);
    out.push([start, end]);
  }
  return out;
}

function haversineKm(a, b) {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function median(values) {
  const s = values.slice().sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

function albumWindows(album) {
  const wins = [];
  const p = album.profile;
  if (p && p.days.size) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const d of p.days) { lo = Math.min(lo, d); hi = Math.max(hi, d); }
    wins.push([lo, hi]);
  }
  const s = dayNum(album.startDate);
  const e = dayNum(album.endDate);
  if (Number.isFinite(s) && Number.isFinite(e)) wins.push([Math.min(s, e), Math.max(s, e)]);
  for (const w of nameMonthWindows(album.name)) wins.push(w);
  return wins;
}

/**
 * 为一个未整理的拍摄聚类找最合适的已有相册（自己的或共享给自己的）。
 * 结合日期窗口重叠、相册照片的国家/城市/坐标、标题中的地名，以及完全相同的缩略图（同一张照片）。
 * 地理信息两边都有却完全不一致时直接排除，避免把家中照片推进同期的旅行相册。
 */
function matchTripCluster(cluster, albums) {
  const items = Array.isArray(cluster && cluster.items) ? cluster.items : [];
  const clusterDays = new Set();
  const countries = new Map();
  const cities = new Map();
  const lats = [];
  const lons = [];
  let geoItems = 0;
  for (const it of items) {
    const d = dayNum(it.fileCreatedAt || it.day);
    if (Number.isFinite(d)) clusterDays.add(d);
    const c = norm(it.country);
    const ci = norm(it.city);
    if (c || ci) geoItems++;
    if (c) countries.set(c, (countries.get(c) || 0) + 1);
    if (ci) cities.set(ci, (cities.get(ci) || 0) + 1);
    const lat = finite(it.latitude);
    const lon = finite(it.longitude);
    if (lat !== null && lon !== null) { lats.push(lat); lons.push(lon); }
  }
  if (!clusterDays.size) return null;
  const center = lats.length ? [median(lats), median(lons)] : null;
  const thumbs = new Set(items.map((x) => x.thumbhash).filter(Boolean));
  const clusterHasGeo = geoItems >= Math.max(1, Math.ceil(items.length * 0.3));

  let best = null;
  for (const album of Array.isArray(albums) ? albums : []) {
    if (!album || !album.profile) continue;
    const wins = albumWindows(album);
    if (!wins.length) continue;
    let inWindow = 0;
    let onAlbumDay = 0;
    for (const d of clusterDays) {
      if (wins.some(([s, e]) => d >= s - TRIP_TOLERANCE_DAYS && d <= e + TRIP_TOLERANCE_DAYS)) inWindow++;
      if (album.profile.days.has(d) || album.profile.days.has(d - 1) || album.profile.days.has(d + 1)) onAlbumDay++;
    }
    const dateShare = inWindow / clusterDays.size;
    if (dateShare < 0.5) continue;
    const dayShare = onAlbumDay / clusterDays.size;

    const share = (map, set) => {
      let hit = 0;
      let total = 0;
      for (const [k, n] of map) { total += n; if (set.has(k)) hit += n; }
      return total ? hit / total : 0;
    };
    const countryShare = share(countries, album.profile.countries);
    const cityShare = share(cities, album.profile.cities);
    const title = norm(album.name);
    const named = [...countries.keys(), ...cities.keys()].find((k) => k.length >= 2 && title.includes(k)) || "";
    let near = false;
    if (center && album.profile.points.length) {
      near = album.profile.points.some((pt) => haversineKm(center, pt) <= NEAR_KM);
    }
    let overlap = 0;
    for (const h of thumbs) if (album.profile.thumbhashes.has(h)) overlap++;
    const albumHasGeo = album.profile.countries.size > 0 || album.profile.cities.size > 0 || album.profile.points.length > 0;
    const geoOk = countryShare >= 0.5 || cityShare >= 0.3 || near || Boolean(named);
    if (clusterHasGeo && albumHasGeo && !geoOk && !overlap) continue;
    const dateOnly = !clusterHasGeo && !albumHasGeo;
    const span = wins[0][1] - wins[0][0];
    if (!geoOk && !overlap && !(dateOnly && dayShare >= 0.6 && span <= 31)) continue;

    const score = dateShare * 2 + dayShare + countryShare + cityShare + (near ? 1 : 0) + (named ? 0.5 : 0) +
      Math.min(overlap, 5) * 0.5 + (album.isOwned ? 0.05 : 0);
    if (!best || score > best.score) {
      const place = named || [...cities.keys()].find((k) => album.profile.cities.has(k)) ||
        [...countries.keys()].find((k) => album.profile.countries.has(k)) || "";
      const hit = place ? items.find((x) => norm(x.city) === place || norm(x.country) === place) : null;
      best = {
        album,
        score,
        overlap,
        place: hit ? (norm(hit.city) === place ? hit.city : hit.country) : "",
        dateOnly: !geoOk && !overlap,
      };
    }
  }
  return best;
}

// Immich 人脸框：按原图尺寸归一化，避免缩略图和原图坐标系不同。
function faceBoxes(asset) {
  const out = [];
  for (const p of Array.isArray(asset && asset.people) ? asset.people : []) {
    if (!p || typeof p.id !== "string") continue;
    for (const f of Array.isArray(p.faces) ? p.faces : []) {
      const { imageWidth: w, imageHeight: h, boundingBoxX1: x1, boundingBoxY1: y1, boundingBoxX2: x2, boundingBoxY2: y2 } = f || {};
      if (![w, h, x1, y1, x2, y2].every(Number.isFinite) || w <= 0 || h <= 0 || x2 <= x1 || y2 <= y1) continue;
      out.push({ personId: p.id, name: String(p.name || "").trim(), hidden: Boolean(p.isHidden),
        box: [x1 / w, y1 / h, x2 / w, y2 / h] });
    }
  }
  return out;
}

function iou(a, b) {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 同一张照片（内容校验相同）在共享方与成员库中各有一份时，按人脸位置一一对应。
 * 只接受双方互为最佳且重叠度足够的框；allowedNames 之外的名字一律丢弃。
 */
function matchFaces(sourceAsset, viewerAsset, allowedNames) {
  const src = faceBoxes(sourceAsset).filter((f) => f.name && !f.hidden && allowedNames.has(f.name));
  const dst = faceBoxes(viewerAsset);
  const pairs = [];
  for (const s of src) {
    let bestD = null;
    let bestV = 0;
    for (const d of dst) { const v = iou(s.box, d.box); if (v > bestV) { bestV = v; bestD = d; } }
    if (!bestD || bestV < 0.5) continue;
    let back = 0;
    for (const o of src) back = Math.max(back, iou(o.box, bestD.box));
    if (back > bestV) continue;
    pairs.push({ viewerPersonId: bestD.personId, name: s.name });
  }
  return pairs;
}

// 投票：只有一个名字明确领先时才映射，冲突时宁可不显示。
function resolveVotes(votes) {
  const out = new Map();
  for (const [personId, byName] of votes) {
    const ranked = [...byName.entries()].sort((a, b) => b[1] - a[1]);
    if (!ranked.length || (ranked[1] && ranked[1][1] * 2 > ranked[0][1])) continue;
    out.set(personId, ranked[0][0]);
  }
  return out;
}

/**
 * 按单本相册开放：rows 是只按「本人可见的相册 ID」投影出的宠物相册归属 [{ owner, album }]，
 * 调用方从不加载他人完整的整理设置，未共享的相册 ID 根本不在输入里。
 * 每位所有者输出共享给本人的那一本或两本；rev 只由可见范围决定，所有者改动未共享的那一本不会影响它。
 */
function visibleSharedPetPairs(rows, sharedAlbums, viewerId) {
  const byId = new Map();
  for (const a of Array.isArray(sharedAlbums) ? sharedAlbums : []) if (a && a.id) byId.set(a.id, a);
  const byOwner = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const album = row && byId.get(row.album);
    if (!album || !row.owner || row.owner === viewerId || album.ownerId !== row.owner || !album.isMember) continue;
    if (!byOwner.has(row.owner)) byOwner.set(row.owner, new Map());
    byOwner.get(row.owner).set(album.id, album);
  }
  const out = [];
  for (const [owner, albums] of byOwner) {
    const list = [...albums.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)).slice(0, 2);
    const rev = createHash("sha256").update(JSON.stringify(["pets", owner, list.map((a) => a.id)])).digest("hex").slice(0, 24);
    out.push({ owner, rev, albums: list });
  }
  return out.sort((x, y) => (x.owner < y.owner ? -1 : x.owner > y.owner ? 1 : 0));
}

/** 本人当前可见的共享范围指纹：相册、成员角色、照片数与更新时间任一变化（含撤销共享）都会改变。 */
function sharedScopeFingerprint(list, viewerId, ownerOf) {
  const parts = [];
  for (const a of Array.isArray(list) ? list : []) {
    if (!a || typeof a.id !== "string") continue;
    const owner = ownerOf ? ownerOf(a) : "";
    if (!owner || owner === viewerId) continue;
    const me = (a.albumUsers || []).find((u) => u && u.user && u.user.id === viewerId);
    if (!me) continue;
    parts.push([a.id, String(me.role || ""), Number(a.assetCount) || 0, String(a.updatedAt || "")]);
  }
  parts.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

const SHARED_PEOPLE_TTL_MS = 10 * 60 * 1000;
const SHARED_PEOPLE_MAX_ALBUMS = 40;
const SHARED_PEOPLE_MAX_ASSETS = 600;
const SHARED_PEOPLE_MAX_MAPPING_ASSETS = 120;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

/**
 * 共享人物：成员看到的人物名称只来自「共享给本人的相册」里的照片。
 * 1. 用成员自己的密钥列出共享相册及其中的照片，得到本人可见的共享照片白名单；
 * 2. 只对白名单中的照片逐张读取其人物与人脸框（使用照片所有者的密钥，且核对照片 ID 与所有者），
 *    不枚举所有者的人物库，也不做任何不限范围的检索，未共享照片的元数据不会进入处理流程；
 * 3. 成员库里若有同一张照片（内容校验一致），按人脸位置把成员的「待命名」人物簇对应到该名字。
 * 全程不写 Immich；结果按本人当前可见范围的指纹缓存，撤销共享后立即失效。
 */
function installSharedPeople(app, deps) {
  const { auth, binding, snapshot, verify, keyFor, get, request, albumIds, ownerOf, uuid } = deps;
  const cache = new Map();
  const inflight = new Map();
  const valid = (id) => typeof id === "string" && uuid.test(id);
  const nameKey = (name) => createHash("sha256").update(name).digest("hex").slice(0, 16);

  async function build(row, list) {
    const viewer = String(row.immich_user_id || "").trim();
    const albums = list.filter((a) => valid(a?.id) && ownerOf(a) && ownerOf(a) !== viewer &&
      (a.albumUsers || []).some((u) => u?.user?.id === viewer));
    let complete = albums.length <= SHARED_PEOPLE_MAX_ALBUMS;
    const visible = new Map(); // assetId -> { albumId, ownerId, day }，仅限本人可见
    const scoped = albums.slice(0, SHARED_PEOPLE_MAX_ALBUMS);
    const indexes = await mapLimit(scoped, 3, (a) => albumIds(a.id, row.api_key, { rows: true }).catch(() => null));
    scoped.forEach((a, i) => {
      const idx = indexes[i];
      if (!idx || !idx.complete) complete = false;
      for (const [id, r] of (idx && idx.rows) || []) {
        if (r.ownerId && r.ownerId !== viewer && !visible.has(id)) visible.set(id, { id, albumId: a.id, ownerId: r.ownerId, day: r.day || "" });
      }
    });
    const candidates = [...visible.values()]
      .filter((a) => keyFor(a.ownerId))
      .sort((x, y) => (x.day < y.day ? 1 : x.day > y.day ? -1 : 0));
    if (candidates.length > SHARED_PEOPLE_MAX_ASSETS) complete = false;
    const details = await mapLimit(candidates.slice(0, SHARED_PEOPLE_MAX_ASSETS), 4, async (a) => {
      try {
        const key = keyFor(a.ownerId);
        const src = key && await get(`/api/assets/${a.id}`, key);
        // 只接受与白名单一致的那张照片；任何不一致都丢弃，不回退到其他读取方式。
        return src && src.id === a.id && src.ownerId === a.ownerId ? { asset: a, src } : null;
      } catch {
        complete = false;
        return null;
      }
    });
    const identities = new Map(); // name -> { name, assets: [{ id, albumId }] }
    const named = [];
    for (const d of details) {
      if (!d) continue;
      const faces = faceBoxes(d.src).filter((f) => f.name && !f.hidden);
      if (!faces.length) continue;
      named.push(d);
      for (const name of new Set(faces.map((f) => f.name))) {
        const ident = identities.get(name) || { name, assets: [] };
        ident.assets.push({ id: d.asset.id, albumId: d.asset.albumId });
        identities.set(name, ident);
      }
    }

    // 同一张照片在成员库中的副本：按人脸位置映射成员自己的人物簇。
    const allowed = new Set(identities.keys());
    const votes = new Map();
    if (named.length > SHARED_PEOPLE_MAX_MAPPING_ASSETS) complete = false;
    await mapLimit(named.slice(0, SHARED_PEOPLE_MAX_MAPPING_ASSETS), 3, async ({ src }) => {
      try {
        if (typeof src.checksum !== "string" || !src.checksum) return;
        const r = await request("/api/search/metadata", row.api_key, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ checksum: src.checksum, page: 1, size: 5, isTrashed: false }), timeoutMs: 15000 });
        if (!r.ok) { await r.body?.cancel(); return; }
        const dups = ((await r.json())?.assets?.items || []).filter((d) => valid(d?.id) && d.ownerId === viewer && d.checksum === src.checksum);
        for (const d of dups) {
          const mine = await get(`/api/assets/${d.id}`, row.api_key);
          if (!mine || mine.id !== d.id || mine.ownerId !== viewer) continue;
          for (const { viewerPersonId, name } of matchFaces(src, mine, allowed)) {
            if (!votes.has(viewerPersonId)) votes.set(viewerPersonId, new Map());
            const byName = votes.get(viewerPersonId);
            byName.set(name, (byName.get(name) || 0) + 1);
          }
        }
      } catch {
        complete = false;
      }
    });
    const mapping = {};
    for (const [personId, name] of resolveVotes(votes)) mapping[personId] = { name, key: nameKey(name) };
    return {
      ready: true,
      complete,
      identities: [...identities.values()]
        .sort((x, y) => y.assets.length - x.assets.length || x.name.localeCompare(y.name))
        .map((x) => ({
          key: nameKey(x.name),
          name: x.name,
          count: x.assets.length,
          thumbUrl: `/api/family/photos/assets/${x.assets[0].id}/thumbnail?albumId=${encodeURIComponent(x.assets[0].albumId)}`,
        })),
      mapping,
    };
  }

  app.get("/api/family/photos/people/shared", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    res.set("Vary", "Cookie");
    try {
      const user = auth(req);
      if (!user) return res.status(401).json({ statusCode: 401, error: "auth_required", message: "请先登录家庭账号" });
      const row = binding(user);
      const snap = row && snapshot(user, row);
      if (!snap || !snap.immichUserId) return res.json({ ready: false, identities: [], mapping: {} });
      const uid = String(user.id);
      const stamp = `${snap.immichUserId}:${snap.keyHash}:${snap.bindingGen}`;
      // 每次请求都用本人密钥读取当前共享范围：撤销共享后指纹变化，旧结果绝不复用。
      const scope = await get("/api/albums?shared=true", row.api_key);
      if (!Array.isArray(scope)) throw new Error("shared_albums_unavailable");
      const fp = sharedScopeFingerprint(scope, snap.immichUserId, ownerOf);
      const hit = cache.get(uid);
      const refresh = String((req.query && req.query.refresh) || "") === "1";
      if (hit && hit.stamp === stamp && hit.fp === fp && Date.now() - hit.at < SHARED_PEOPLE_TTL_MS && !refresh) return res.json(hit.data);
      if (hit && (hit.stamp !== stamp || hit.fp !== fp)) cache.delete(uid);
      let job = inflight.get(uid);
      if (!job || job.stamp !== stamp || job.fp !== fp) {
        job = { stamp, fp, promise: build(row, scope) };
        inflight.set(uid, job);
        job.promise.finally(() => { if (inflight.get(uid) === job) inflight.delete(uid); }).catch(() => {});
      }
      const data = await job.promise;
      // 计算期间换绑、解绑或共享范围变化：丢弃结果，让前端重新请求。
      if (!verify(user, snap).ok) return res.status(409).json({ statusCode: 409, error: "immich_binding_changed", message: "云相册绑定已变更，请重试" });
      const after = await get("/api/albums?shared=true", row.api_key);
      if (!Array.isArray(after) || sharedScopeFingerprint(after, snap.immichUserId, ownerOf) !== fp) {
        cache.delete(uid);
        return res.status(409).json({ statusCode: 409, error: "shared_scope_changed", message: "共享范围已变化，请重试" });
      }
      if (data.complete) cache.set(uid, { stamp, fp, at: Date.now(), data });
      return res.json(data);
    } catch {
      return res.status(502).json({ statusCode: 502, error: "shared_people_failed", message: "读取共享人物失败，请稍后重试" });
    }
  });
}

module.exports = {
  bucketRows, emptyProfile, addToProfile, nameMonthWindows, matchTripCluster,
  faceBoxes, iou, matchFaces, resolveVotes, visibleSharedPetPairs, sharedScopeFingerprint, dayNum, installSharedPeople,
};
