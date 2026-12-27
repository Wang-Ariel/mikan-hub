import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
const requireFromHub = createRequire(path.join(REPO_ROOT, "family-hub", "package.json"));
const XLSX = requireFromHub("@e965/xlsx");
const jwt = requireFromHub("jsonwebtoken");
const pingvinUploadAttempt = requireFromHub(path.join(REPO_ROOT, "patches", "pingvin", "uploadAttempt.js"));

const JWT_SECRET = "ci-test-jwt-secret-not-for-prod-1234567890";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

// Pure-Node minimal PNG encoder for realistic colorful visual test fixtures (zero external deps)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function makeScenePng(width, height, topRgb, bottomRgb, accentRgb) {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  const cx = width * 0.72;
  const cy = height * 0.28;
  const sunR = Math.min(width, height) * 0.14;

  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    const t = y / Math.max(1, height - 1);
    const hillY = height * (0.66 + 0.08 * Math.sin((y * 0.01) + 1));
    for (let x = 0; x < width; x++) {
      const mountain = height * (0.64 + 0.09 * Math.sin((x / width) * Math.PI * 2.2) + 0.04 * Math.cos((x / width) * Math.PI * 5));
      const dx = x - cx;
      const dy = y - cy;
      let r, g, b;
      if (dx * dx + dy * dy < sunR * sunR) {
        [r, g, b] = accentRgb;
      } else if (y > mountain && y < hillY + height * 0.4) {
        const mt = (y - mountain) / Math.max(1, height - mountain);
        r = Math.round(bottomRgb[0] * (0.55 - mt * 0.2));
        g = Math.round(bottomRgb[1] * (0.6 - mt * 0.2));
        b = Math.round(bottomRgb[2] * (0.68 - mt * 0.15));
      } else {
        r = Math.round(topRgb[0] + (bottomRgb[0] - topRgb[0]) * t);
        g = Math.round(topRgb[1] + (bottomRgb[1] - topRgb[1]) * t);
        b = Math.round(topRgb[2] + (bottomRgb[2] - topRgb[2]) * t);
      }
      const p = rowOff + 1 + x * 3;
      raw[p] = Math.max(0, Math.min(255, r));
      raw[p + 1] = Math.max(0, Math.min(255, g));
      raw[p + 2] = Math.max(0, Math.min(255, b));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Real 2.49s 64x64 VP9-in-MP4 clip (ISO BMFF ftyp + royalty-free vp09 codec, decodable in Chromium & Edge)
const REAL_VP9_MP4_BASE64 =
  "AAAAJGZ0eXBpc29tAAACAGlzb21pc282aXNvMnZwMDltcDQxAAACt21vb3YAAAB4bXZoZAEAAAAAAAAA50GvhgAAAADnQa+GAAAD6AAAAAAAAAm5AAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAIPdHJhawAAAGh0a2hkAQAAAwAAAADnQa+GAAAAAOdBr4YAAAABAAAAAAAAAAAAAAm5AAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAABAAAAAQAAAAAABn21kaWEAAAAsbWRoZAEAAAAAAAAA50GvhgAAAADnQa+GAAB1MAAAAAAAAAm5VcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAAT5taW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAlZGluZgAAAB1kcmVmAAAAAAAAAAEAAAANdXJsIAAAAAEAAAAA/XN0YmwAAAAQc3RzYwAAAAAAAAAAAAAAEHN0dHMAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAALFzdHNkAAAAAAAAAAEAAAChdnAwOQAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAABAAEAASAAAAEgAAAAAAAAAAQpWUEMgQ29kaW5nAAAAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAAAAAAAAAAAABR2cGNDAQAAAAAAgQENAQAAAAAAE2NvbHJuY2x4AAEADQABgAAAAChtdmV4AAAAIHRyZXgAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAAAAAADQbW9vZgAAABBtZmhkAAAAAAAAAAEAAAC4dHJhZgAAABR0ZmhkAAIAIAAAAAEBAQAAAAAAFHRmZHQBAAAAAAAAAAAAAAAAAACIdHJ1bgEAAwUAAAAOAAAA2AIAAAAAABQtAAAATAAAFRQAAAAnAAAVjAAAACwAABQbAAAAKAAAFAQAAAApAAAUFAAAAC0AABW5AAAALwAAFEoAAAAtAAAUQwAAAC8AACiIAAAAGwAAFBEAAABDAAAUMAAAADQAABW3AAAAUAAAA+cAAAAvAAACwW1kYXSCSYNCUAPwA/YeOCQcGQoAACBAAGtD/a/6GzaI/2C9c36SebsJVMZ9X4NVF2PR91MK7uFGg0CwCswb///iyf///oUgAAAF6+AAGAcAhgBAkpy8V+AAA3AAABYhk4v/xKUlYMAaCd+bBz/Mte6IN+NmSfQAhgBAkpysV0AAA3AAABYsWYJgmCYHLcRYR8+hf0j59C/p/2bjG5QXm+7FwACGAECSnKRW4AADcAAAFiGTi//EpSVgwBoJ35sHP/TLwB4GOfN92LgAhgBAkpyUVkAAA3AAABYhk4v/xKUlYMAaCd+bBz/MvO3sPU/w/VeXIACGAECSnIhVoAADcAAAFixZgmCYJgctxFhHz6F/SPn0L+n/5b80+b511SJR0ACGAECSnIRVYAADcAAAFixZgmCYJgctxFhHz6F/SPn0L+n/9PfLfmiIfuLP2J+AAIYAQJKcgFUAAANwAAAWLFmCYJgmBy3EWEfPoX9I+fQv6f/lvzT5vnXVIlHQAIYAQJKceFSgAANwAAAWLFmCYJgnWkXluLaiufQ06/k+hr/9PfpP9JxR/h+q8uQAhgBAkpx0VGAAA3AAAHTRLJdcl/8m/whBzidAhgBAkpxgUsAAA3AAABYt/XL/UL/k3/tF/qFxq41cav9QuNXGrjV/qFxq41cav//+mr/+l7/+l76S//+Z3+xb/DDBAIYAQJKcZFMgAANwAAAWy90renHDbVtW1bUVz6GnX8n0NOv5Poa//vv+eP4siH/D9V5cgACGAMCSnCRHgAADcAAAFi3/wAf/wAf/wAf/wAf/wAfmA/MB+YD/+AD8wH5gPzAf/wAfmA/MB+YD////ln//wz//4Z/vP///Ad//Ad//Ad7gAIYAQJKcbFOgAANwAAAWLFmCYJgmBy3EWEfPoX9I+fQv6f/09+k/0nFH+H6ry5AAAAAATG1mcmEAAAA0dGZyYQEAAAAAAAABAAAAPwAAAAEAAAAAAAAAAAAAAAAAAALbAAAAAQAAAAEAAAABAAAAEG1mcm8AAAAAAAAATA==";

function makeDecodableMp4Bytes() {
  return Buffer.from(REAL_VP9_MP4_BASE64, "base64");
}

// Minimal ZIP writer/reader (deflate, UTF-8 names) used to mirror Pingvin's archiver-based
// share ZIP in the mock upstream and to verify extracted folder layouts in tests.
// Entry names go through the same sanitising archiver applies (archiver-utils sanitizePath).
export function archiverSanitizeEntryName(name) {
  return String(name || "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "")
    .replace(/^\w+:/, "")
    .replace(/^(\.\.\/|\/)+/, "");
}

export function buildZipArchive(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(archiverSanitizeEntryName(entry.name), "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || "");
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

export function readZipArchive(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("ZIP end of central directory not found");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Bad ZIP central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString("utf8");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(dataStart, dataStart + csize);
    out.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export const SPECIAL_ASSETS = {
  ADVERSARIAL_FILENAME: "11111111-1111-4111-8111-111111111191",
  UNICODE_BOUNDARY: "11111111-1111-4111-8111-111111111192",
  REDIRECT_TRAP: "11111111-1111-4111-8111-111111111193",
  STREAM_DELAYED: "11111111-1111-4111-8111-111111111194",
  STREAM_DISCONNECT: "11111111-1111-4111-8111-111111111195",
  STREAM_STALL: "11111111-1111-4111-8111-111111111196",
  SHARED_NON_OWNED_IMAGE: "11111111-1111-4111-8111-111111111197",
  SHARED_NON_OWNED_VIDEO: "11111111-1111-4111-8111-111111111198",
  STREAM_SLOW_CLIENT: "11111111-1111-4111-8111-111111111199",
  LONG_CJK_FILENAME: "11111111-1111-4111-8111-11111111119a",
  LONG_EMOJI_FILENAME: "11111111-1111-4111-8111-11111111119b",
  GZIP_UPSTREAM: "11111111-1111-4111-8111-11111111119c",
  UNSUPPORTED_CODING: "11111111-1111-4111-8111-11111111119d",
  MIXED_CODING_CHAIN: "11111111-1111-4111-8111-11111111119e",
  IDENTITY_CODING_CHAIN: "11111111-1111-4111-8111-11111111119f",
};

async function startMockImmichServer() {
  const OWNER_KEY = "ci-dummy-immich-key-1234567890";
  const RESTRICTED_KEY = "ci-restricted-immich-key-9876543210";
  const LEGACY_KEY = "ci-legacy-immich-key-5555555555";
  const REUSED_OLD_KEY = "ci-deleted-owner-key-7777777777";
  const UPLOAD_ONLY_KEY = "ci-upload-only-no-user-read-key-4444444444";
  const BINDABLE_KEY = "ci-bindable-immich-key-6666666666";
  const keysWithoutUserRead = new Set([UPLOAD_ONLY_KEY]);
  let systemConfigAdminAllowed = true;
  let systemConfigPutMode = "normal"; // "normal" | "deny-403" | "commit-then-500"
  let jobsGetStatusOverride = 0; // 0 = normal, e.g. 500 = upstream failure
  let jobsGetBodyOverride = null; // optional custom JSON object on 200 GET /api/jobs
  let jobPutStatusOverride = 0; // 0 = normal, e.g. 500 = accepted-but-failed response
  let mockSystemConfig = {
    oauth: {
      enabled: true,
      issuerUrl: "https://idp.example.com/.well-known/openid-configuration",
      clientId: "ci-mock-oauth-client-id",
      clientSecret: "ci-mock-oauth-client-secret",
      scope: "openid email profile",
    },
    smtp: {
      enabled: true,
      from: "noreply@example.com",
      transport: {
        host: "smtp.example.com",
        port: 587,
        username: "smtp-user",
        password: "ci-mock-smtp-password",
      },
    },
    passwordLogin: { enabled: true },
    storageTemplate: { enabled: true, template: "{{y}}/{{MM}}/{{filename}}" },
    machineLearning: {
      enabled: true,
      urls: ["http://immich-machine-learning:3003"],
      clip: { enabled: true, modelName: "ViT-B-32__openai" },
      facialRecognition: { enabled: true, modelName: "buffalo_l", maxDistance: 0.5, minFaces: 3, minScore: 0.7 },
      duplicateDetection: { enabled: true, maxDistance: 0.01 },
    },
  };
  const systemConfigPutHistory = [];
  const duplicateJobCommands = [];
  let mockDuplicateQueueState = {
    jobCounts: { active: 0, waiting: 0, delayed: 0, completed: 12, failed: 0, paused: 0 },
    queueStatus: { isActive: false, isPaused: false },
  };

  const redirectTrapHits = [];
  const redirectTrapServer = http.createServer((req, res) => {
    redirectTrapHits.push({ url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("leaked");
  });
  const trapPort = await getFreePort();
  await new Promise((resolve) => redirectTrapServer.listen(trapPort, "127.0.0.1", resolve));
  const redirectTrapUrl = `http://127.0.0.1:${trapPort}`;

  const palettes = [
    [[255, 165, 96], [234, 88, 12], [255, 244, 196]],   // Warm sunset
    [[96, 175, 245], [37, 99, 235], [254, 240, 138]],   // Coastal blue
    [[110, 200, 155], [22, 101, 52], [253, 224, 71]],   // Alpine green
    [[196, 132, 236], [107, 33, 168], [253, 186, 116]], // Dusk violet
    [[248, 133, 148], [190, 24, 93], [255, 241, 242]],  // Sakura pink
    [[94, 205, 212], [15, 118, 110], [254, 249, 195]],  // Lagoon teal
    [[251, 191, 36], [180, 83, 9], [255, 251, 235]],    // Golden autumn
    [[148, 163, 184], [51, 65, 85], [226, 232, 240]],   // Misty peak
  ];

  const ownerAssets = [
    { id: "11111111-1111-4111-8111-111111111101", bucket: "2026-12-01", isImage: true, ratio: 1.333, fileCreatedAt: "2026-12-07T09:42:38.217", localOffsetHours: 8, duration: null, city: "Tokyo", country: "Japan", palette: 0, filename: "家庭旅行_东京.png" },
    { id: "11111111-1111-4111-8111-111111111102", bucket: "2026-12-01", isImage: false, ratio: 0.5625, fileCreatedAt: "2026-12-06T18:15:10.000", localOffsetHours: 8, duration: 18400, city: "Tokyo", country: "Japan", palette: 1, filename: "shibuya_clip.mp4" },
    { id: "11111111-1111-4111-8111-111111111103", bucket: "2026-12-01", isImage: true, ratio: 0.75, fileCreatedAt: "2026-12-05T14:20:00.000", localOffsetHours: 8, duration: null, city: "Kamakura", country: "Japan", palette: 2, filename: "kamakura_sea.png" },
    { id: "11111111-1111-4111-8111-111111111104", bucket: "2026-12-01", isImage: true, ratio: 1.5, fileCreatedAt: "2026-12-02T11:05:00.000", localOffsetHours: 8, duration: null, city: "Yokohama", country: "Japan", palette: 3, filename: "sunset_harbor.png" },
    { id: "11111111-1111-4111-8111-111111111105", bucket: "2026-11-01", isImage: true, ratio: 1.0, fileCreatedAt: "2026-11-24T16:30:00.000", localOffsetHours: 8, duration: null, city: "Beijing", country: "China", palette: 4, filename: "autumn_park.png" },
    { id: "11111111-1111-4111-8111-111111111106", bucket: "2026-11-01", isImage: true, ratio: 1.333, fileCreatedAt: "2026-11-18T10:12:00.000", localOffsetHours: 8, duration: null, city: "Beijing", country: "China", palette: 5, filename: "lake_morning.png" },
    { id: "11111111-1111-4111-8111-111111111107", bucket: "2026-11-01", isImage: true, ratio: 0.75, fileCreatedAt: "2026-11-09T20:00:00.000", localOffsetHours: 8, duration: null, city: "Beijing", country: "China", palette: 6, filename: "dinner.png" },
    { id: "11111111-1111-4111-8111-111111111108", bucket: "2026-10-01", isImage: true, ratio: 1.333, fileCreatedAt: "2026-10-15T08:45:00.000", localOffsetHours: 8, duration: null, city: "Kyoto", country: "Japan", palette: 7, filename: "kyoto_temple.png" },
    { id: "11111111-1111-4111-8111-111111111109", bucket: "2026-10-01", isImage: false, ratio: 1.777, fileCreatedAt: "2026-10-12T17:10:00.000", localOffsetHours: 8, duration: 65000, city: "Kyoto", country: "Japan", palette: 0, filename: "kyoto_walk.mp4" },
    { id: "11111111-1111-4111-8111-111111111110", bucket: "2026-09-01", isImage: true, ratio: 1.333, fileCreatedAt: "2026-09-20T12:00:00.000", localOffsetHours: 8, duration: null, city: "Shanghai", country: "China", palette: 1, filename: "bund_view.png" },
  ];

  const restrictedAssets = [
    { id: "22222222-2222-4222-8222-222222222201", bucket: "2026-12-01", isImage: true, ratio: 1.0, fileCreatedAt: "2026-12-03T12:00:00.000", localOffsetHours: 8, duration: null, city: "Hangzhou", country: "China", palette: 2, filename: "westlake.png" },
    { id: "22222222-2222-4222-8222-222222222202", bucket: "2026-12-01", isImage: false, ratio: 1.777, fileCreatedAt: "2026-12-02T15:30:00.000", localOffsetHours: 8, duration: 12000, city: "Hangzhou", country: "China", palette: 4, filename: "westlake_boat.mp4" },
  ];

  // Assets owned by owner (immich-u-1) to which Immich grants upstream shared/partner view access to RESTRICTED_KEY
  const sharedToRestrictedAssets = [
    { id: SPECIAL_ASSETS.SHARED_NON_OWNED_IMAGE, ownerId: "immich-u-1", isImage: true, palette: 5, filename: "shared_family_secret.png" },
    { id: SPECIAL_ASSETS.SHARED_NON_OWNED_VIDEO, ownerId: "immich-u-1", isImage: false, palette: 6, filename: "shared_family_video.mp4" },
  ];

  const legacyAssets = [
    { id: "33333333-3333-4333-8333-333333333301", bucket: "2026-12-01", isImage: true, ratio: 1.0, fileCreatedAt: "2026-12-01T10:00:00.000", localOffsetHours: 8, duration: null, city: "Nanjing", country: "China", palette: 3, filename: "legacy.png" },
  ];

  const thumbCache = new Map();
  const previewCache = new Map();
  const videoBytes = makeDecodableMp4Bytes();

  function getThumbPng(paletteIdx) {
    if (!thumbCache.has(paletteIdx)) {
      const [t, b, a] = palettes[paletteIdx % palettes.length];
      thumbCache.set(paletteIdx, makeScenePng(140, 140, t, b, a));
    }
    return thumbCache.get(paletteIdx);
  }

  function getPreviewPng(paletteIdx) {
    if (!previewCache.has(paletteIdx)) {
      const [t, b, a] = palettes[paletteIdx % palettes.length];
      previewCache.set(paletteIdx, makeScenePng(480, 360, t, b, a));
    }
    return previewCache.get(paletteIdx);
  }

  function sendBufferWithRange(req, res, buf, contentType, extraHeaders = {}) {
    const total = buf.length;
    const rangeHeader = req.headers.range;
    const ifRange = req.headers["if-range"];
    const etag = extraHeaders.ETag || null;
    const ifRangeMatches = !ifRange || !etag || String(ifRange).trim() === String(etag).trim();
    if (rangeHeader && ifRangeMatches) {
      const m = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/);
      if (!m) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      const start = m[1] === "" ? 0 : parseInt(m[1], 10);
      const end = m[2] === "" ? total - 1 : Math.min(total - 1, parseInt(m[2], 10));
      if (start > end || start >= total) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      const slice = buf.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Type": contentType,
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        ...extraHeaders,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(total),
      "Accept-Ranges": "bytes",
      ...extraHeaders,
    });
    res.end(buf);
  }

  const requestLog = [];
  const streamEvents = [];
  const disconnectEvents = [];
  const slowClientEvents = [];
  const MOCK_ALBUM_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const MOCK_SHARED_ALBUM_UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const MOCK_LINK_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const MOCK_FAMILY_USER_UUID = "55555555-5555-4555-8555-555555555555";
  const MOCK_PERSON_UUID = "66666666-6666-4666-8666-666666666666";
  const MOCK_PERSON_UUID_2 = "66666666-6666-4666-8666-666666666667";
  // Real Immich v3 shape: owner is inside albumUsers with role="owner", NO top-level ownerId/owner, NO album.assets on GET /api/albums/:id!
  const mockAlbums = [
    {
      id: MOCK_ALBUM_UUID,
      albumName: "三亚旅行",
      description: "全家海边合影",
      assetCount: 2,
      shared: false,
      startDate: "2026-12-01T00:00:00.000Z",
      endDate: "2026-12-07T00:00:00.000Z",
      albumUsers: [
        { user: { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" }, role: "owner" },
      ],
      albumThumbnailAssetId: "11111111-1111-4111-8111-111111111101",
      updatedAt: "2026-10-01T10:00:00.000Z",
    },
  ];
  const extraAlbumsById = new Map([
    [
      MOCK_SHARED_ALBUM_UUID,
      {
        id: MOCK_SHARED_ALBUM_UUID,
        albumName: "共享京都",
        description: "指定成员共享相册",
        assetCount: 1,
        shared: true,
        startDate: "2026-11-01T00:00:00.000Z",
        endDate: "2026-11-05T00:00:00.000Z",
        albumUsers: [
          { user: { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" }, role: "owner" },
          { user: { id: "immich-u-2", name: "Restricted Guest", email: "restricted@example.com" }, role: "viewer" },
        ],
        albumThumbnailAssetId: "11111111-1111-4111-8111-111111111101",
        updatedAt: "2026-09-15T10:00:00.000Z",
      },
    ],
  ]);
  const mockPeople = [
    { id: MOCK_PERSON_UUID, name: "示例", isHidden: false, isFavorite: true, birthDate: null },
    { id: MOCK_PERSON_UUID_2, name: "", isHidden: false, isFavorite: false, birthDate: null },
  ];
  const mockPartnersBy = [];
  const mockPartnersWith = [
    { id: MOCK_FAMILY_USER_UUID, name: "Family Member", email: "family@example.com", inTimeline: false },
  ];
  const mockSharedLinks = [
    {
      id: MOCK_LINK_UUID,
      key: "mockSharedKey12345",
      type: "ALBUM",
      description: "三亚旅行公开链接",
      allowDownload: true,
      allowUpload: false,
      showMetadata: true,
      password: null,
      expiresAt: null,
      album: { id: MOCK_ALBUM_UUID, albumName: "三亚旅行", assetCount: 1, albumThumbnailAssetId: "11111111-1111-4111-8111-111111111101" },
      assets: [],
      createdAt: "2026-10-01T12:00:00.000Z",
    },
  ];
  const mockUploads = [];
  const deleteRequests = [];
  let deleteFailurePredicate = null;
  let deleteResponseOverride = null;
  // 可选：像真实 Immich 一样把成功删除的资产移入回收站（时间线不再返回，详情 isTrashed=true）。默认关闭以保持既有场景不变。
  let trashOnDelete = false;
  const trashedAssetIds = new Set();
  let emptyTrashResponseOverride = null;
  let timelineMode = null;
  let uploadRedirectTarget = null;
  let albumsGetHook = null;
  let memoriesGetHook = null;
  let assetThumbHook = null;
  let assetMetaHook = null;
  let omitThumbEtag = false;
  // Immich 资产详情的 checksum 为内容 SHA-1 的 base64；夹具按资产 ID 派生，便于断言删除防回传指纹。
  const mockAssetChecksum = (id) => crypto.createHash("sha1").update(String(id)).digest("base64");

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    const apiKey = req.headers["x-api-key"] || "";
    requestLog.push({
      path: urlObj.pathname,
      query: urlObj.search,
      apiKey,
      acceptEncoding: req.headers["accept-encoding"] || "",
    });

    let assets = null;
    let keyOwnerId = null;
    let keyOwnerEmail = null;
    let canDownloadOriginal = false;
    if (apiKey === OWNER_KEY) {
      assets = ownerAssets;
      keyOwnerId = "immich-u-1";
      keyOwnerEmail = "owner-photos@example.com";
      canDownloadOriginal = true;
    } else if (apiKey === RESTRICTED_KEY) {
      assets = restrictedAssets;
      keyOwnerId = "immich-u-2";
      keyOwnerEmail = "restricted@example.com";
      canDownloadOriginal = false;
    } else if (apiKey === LEGACY_KEY) {
      assets = legacyAssets;
      keyOwnerId = "immich-u-legacy";
      keyOwnerEmail = "legacy@example.com";
      canDownloadOriginal = true;
    } else if (apiKey === UPLOAD_ONLY_KEY) {
      assets = ownerAssets;
      keyOwnerId = "immich-u-1";
      keyOwnerEmail = "owner-photos@example.com";
      canDownloadOriginal = false;
    } else if (apiKey === BINDABLE_KEY) {
      assets = [];
      keyOwnerId = "immich-u-family-new";
      keyOwnerEmail = "family-photos@example.com";
      canDownloadOriginal = true;
    } else {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Invalid API key" }));
      return;
    }

    if (urlObj.pathname === "/api/users/me") {
      if (keysWithoutUserRead.has(apiKey)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            message: "Forbidden: Missing required permission: user.read",
            error: "Forbidden",
            statusCode: 403,
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: keyOwnerId, email: keyOwnerEmail, quotaUsageInBytes: 1234567890, quotaSizeInBytes: null }));
      return;
    }

    if (urlObj.pathname === "/api/assets/statistics" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ images: 8, videos: 1, total: 9 }));
      return;
    }

    if (urlObj.pathname === "/api/download/archive" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from("504b03041400000000000000000000000000000000000000000000000000", "hex"));
      return;
    }

    if (urlObj.pathname === "/api/assets/bulk-upload-check" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [] }));
      return;
    }

    if (urlObj.pathname === "/api/albums" && req.method === "GET") {
      if (typeof albumsGetHook === "function") {
        const handled = await albumsGetHook({ urlObj, req, res, keyOwnerId });
        if (handled || res.writableEnded) return;
      }
      if (uploadRedirectTarget === "albums_get") {
        res.writeHead(302, { Location: `${redirectTrapUrl}/steal-albums-get` });
        res.end();
        return;
      }
      const assetIdFilter = urlObj.searchParams.get("assetId");
      if (assetIdFilter) {
        const matched = assetIdFilter === "11111111-1111-4111-8111-111111111101" ? mockAlbums.slice(0, 1) : [];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(matched));
        return;
      }
      const sharedFilter = urlObj.searchParams.get("shared");
      if (sharedFilter === "true") {
        const allShared = [...mockAlbums, ...extraAlbumsById.values()].filter((a) => {
          if (!a || !a.shared) return false;
          const isOwner = a.ownerId === keyOwnerId;
          const isMember = Array.isArray(a.albumUsers) && a.albumUsers.some((u) => u && u.user && u.user.id === keyOwnerId);
          return isOwner || isMember;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(allShared));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mockAlbums));
      return;
    }

    if (urlObj.pathname === "/api/albums" && req.method === "POST") {
      if (uploadRedirectTarget === "albums_post") {
        req.resume();
        req.on("end", () => {
          res.writeHead(302, { Location: `${redirectTrapUrl}/steal-albums-post` });
          res.end();
        });
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(bodyStr || "{}");
        const created = {
          id: `33333333-3333-4333-8333-33333333330${mockAlbums.length + 1}`,
          albumName: parsed.albumName || "New",
          assetCount: Array.isArray(parsed.assetIds) ? parsed.assetIds.length : 0,
          ownerId: keyOwnerId,
          shared: false,
          albumUsers: [{ user: { id: keyOwnerId, name: keyOwnerId }, role: "owner" }],
        };
        mockAlbums.push(created);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(created));
      });
      return;
    }

    const albumIdMatch = urlObj.pathname.match(/^\/api\/albums\/([^/]+)$/);
    if (albumIdMatch && req.method === "GET") {
      const alb = mockAlbums.find((a) => a.id === albumIdMatch[1]) || extraAlbumsById.get(albumIdMatch[1]);
      if (!alb) { res.writeHead(404); res.end(); return; }
      const albumUsers = Array.isArray(alb.albumUsers) ? alb.albumUsers : [];
      const hasAccess = albumUsers.some((u) => u && u.user && u.user.id === keyOwnerId);
      if (!hasAccess) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Forbidden" }));
        return;
      }
      // Real Immich v3 omits album.assets on GET /api/albums/:id (served via /api/timeline/buckets?albumId=...)
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(alb));
      return;
    }
    if (albumIdMatch && req.method === "PATCH") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const alb = mockAlbums.find((a) => a.id === albumIdMatch[1]);
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (alb && parsed.albumName) alb.albumName = parsed.albumName;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(alb || { id: albumIdMatch[1], albumName: parsed.albumName }));
      });
      return;
    }
    if (albumIdMatch && req.method === "DELETE") {
      const idx = mockAlbums.findIndex((a) => a.id === albumIdMatch[1]);
      if (idx >= 0) mockAlbums.splice(idx, 1);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "DELETE" && /^\/api\/albums\/[^/]+\/assets$/.test(urlObj.pathname)) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "ok", success: true }]));
      });
      return;
    }
    if (req.method === "PUT" && /^\/api\/albums\/([^/]+)\/users$/.test(urlObj.pathname)) {
      const m = urlObj.pathname.match(/^\/api\/albums\/([^/]+)\/users$/);
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const alb = mockAlbums.find((a) => a.id === m[1]) || extraAlbumsById.get(m[1]);
          if (alb && Array.isArray(parsed.albumUsers)) {
            alb.albumUsers = Array.isArray(alb.albumUsers) ? alb.albumUsers : [];
            for (const entry of parsed.albumUsers) {
              if (!entry || !entry.userId) continue;
              if (!alb.albumUsers.some((u) => u && u.user && u.user.id === entry.userId)) {
                alb.albumUsers.push({ user: { id: entry.userId, name: entry.userId, email: `${entry.userId}@example.com` }, role: entry.role || "viewer" });
              }
            }
          }
        } catch {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === "DELETE" && /^\/api\/albums\/([^/]+)\/user\/([^/]+)$/.test(urlObj.pathname)) {
      const m = urlObj.pathname.match(/^\/api\/albums\/([^/]+)\/user\/([^/]+)$/);
      const alb = mockAlbums.find((a) => a.id === m[1]) || extraAlbumsById.get(m[1]);
      if (alb && Array.isArray(alb.albumUsers)) {
        alb.albumUsers = alb.albumUsers.filter((u) => !(u && u.user && u.user.id === m[2]));
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlObj.pathname === "/api/users" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { id: "immich-u-1", name: "Owner User", email: "owner-photos@example.com" },
        { id: MOCK_FAMILY_USER_UUID, name: "Family Member", email: "family@example.com" },
      ]));
      return;
    }

    if (urlObj.pathname === "/api/shared-links" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mockSharedLinks));
      return;
    }
    if (urlObj.pathname === "/api/shared-links" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const created = {
          id: `44444444-4444-4444-8444-44444444440${mockSharedLinks.length + 1}`,
          key: `createdLinkKey${mockSharedLinks.length + 1}`,
          type: parsed.type || "INDIVIDUAL",
          description: parsed.description || "",
          allowDownload: parsed.allowDownload !== false,
          password: parsed.password || null,
          expiresAt: parsed.expiresAt || null,
          assets: [],
          createdAt: new Date().toISOString(),
        };
        mockSharedLinks.push(created);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(created));
      });
      return;
    }
    if (req.method === "DELETE" && /^\/api\/shared-links\/[^/]+$/.test(urlObj.pathname)) {
      const lid = urlObj.pathname.split("/").pop();
      const idx = mockSharedLinks.findIndex((l) => l.id === lid);
      if (idx >= 0) mockSharedLinks.splice(idx, 1);
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlObj.pathname === "/api/assets" && req.method === "PUT") {
      req.resume();
      req.on("end", () => {
        res.writeHead(204);
        res.end();
      });
      return;
    }

    if ((urlObj.pathname === "/api/trash/restore" || urlObj.pathname === "/api/trash/restore/assets" || urlObj.pathname === "/api/trash/empty") && req.method === "POST") {
      req.resume();
      req.on("end", () => {
        if (urlObj.pathname === "/api/trash/empty" && emptyTrashResponseOverride) {
          const ov = typeof emptyTrashResponseOverride === "function" ? emptyTrashResponseOverride() : emptyTrashResponseOverride;
          if (ov) {
            res.writeHead(ov.status || 500, { "Content-Type": "application/json" });
            res.end(JSON.stringify(ov.body || { message: `Simulated Immich empty-trash ${ov.status || 500}` }));
            return;
          }
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }

    // Phase 2 mock Immich endpoints: search/smart, search/metadata, search/explore, people, memories, partners
    if ((urlObj.pathname === "/api/search/smart" || urlObj.pathname === "/api/search/metadata") && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const items = assets.slice(0, 5).map((a) => ({
          ...a,
          ownerId: keyOwnerId,
          type: a.isImage ? "IMAGE" : "VIDEO",
          originalFileName: a.filename,
          exifInfo: { exifImageWidth: 1200, exifImageHeight: 900, city: a.city, country: a.country },
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ assets: { total: items.length, count: items.length, items, nextPage: null } }));
      });
      return;
    }
    if (urlObj.pathname === "/api/search/explore" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { fieldName: "exifInfo.city", items: [{ value: "Tokyo", data: { id: "11111111-1111-4111-8111-111111111101" } }] },
      ]));
      return;
    }
    if (urlObj.pathname === "/api/memories" && req.method === "GET") {
      if (typeof memoriesGetHook === "function") {
        const handled = await memoriesGetHook({ urlObj, req, res, keyOwnerId });
        if (handled || res.writableEnded) return;
      }
      const first = assets[0];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        {
          id: "77777777-7777-4777-8777-777777777777",
          data: { year: 2024 },
          memoryAt: "2024-12-12T00:00:00.000Z",
          assets: first ? [{ ...first, ownerId: keyOwnerId, type: "IMAGE", originalFileName: first.filename, exifInfo: {} }] : [],
        },
      ]));
      return;
    }
    if (urlObj.pathname === "/api/duplicates" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        {
          duplicateId: "88888888-8888-4888-8888-888888888888",
          assets: [
            { ...assets[0], ownerId: keyOwnerId, type: "IMAGE", originalFileName: "photo_hd.jpg", exifInfo: { exifImageWidth: 4000, exifImageHeight: 3000, fileSizeInByte: 5200000 } },
            { ...assets[2], ownerId: keyOwnerId, type: "IMAGE", originalFileName: "photo_small.jpg", exifInfo: { exifImageWidth: 1600, exifImageHeight: 1200, fileSizeInByte: 1100000 } },
            { ...assets[3], ownerId: keyOwnerId, isTrashed: true, type: "IMAGE", originalFileName: "photo_trashed.jpg", exifInfo: { exifImageWidth: 5000, exifImageHeight: 4000, fileSizeInByte: 9000000 } },
          ],
        },
        {
          duplicateId: "88888888-8888-4888-8888-888888888889",
          assets: [
            { ...assets[0], ownerId: "immich-foreign-owner-999", type: "IMAGE", originalFileName: "foreign_1.jpg", exifInfo: { exifImageWidth: 4000, exifImageHeight: 3000, fileSizeInByte: 5200000 } },
            { ...assets[2], ownerId: "immich-foreign-owner-999", type: "IMAGE", originalFileName: "foreign_2.jpg", exifInfo: { exifImageWidth: 1600, exifImageHeight: 1200, fileSizeInByte: 1100000 } },
          ],
        },
      ]));
      return;
    }
    if (/^\/api\/duplicates\/[^/]+$/.test(urlObj.pathname) && req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlObj.pathname === "/api/system-config" && req.method === "GET") {
      if (!systemConfigAdminAllowed || apiKey !== OWNER_KEY) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Forbidden: missing systemConfig.read", statusCode: 403 }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mockSystemConfig));
      return;
    }
    if (urlObj.pathname === "/api/system-config" && req.method === "PUT") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (!systemConfigAdminAllowed || systemConfigPutMode === "deny-403" || apiKey !== OWNER_KEY) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Forbidden: missing systemConfig.update", statusCode: 403 }));
          return;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Invalid JSON" }));
          return;
        }
        systemConfigPutHistory.push(structuredClone(parsed));
        mockSystemConfig = structuredClone(parsed);
        if (systemConfigPutMode === "commit-then-500") {
          systemConfigPutMode = "normal";
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Simulated post-commit failure" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(mockSystemConfig));
      });
      return;
    }
    if (urlObj.pathname === "/api/jobs" && req.method === "GET") {
      if (!systemConfigAdminAllowed || apiKey !== OWNER_KEY) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Forbidden: missing job.read", statusCode: 403 }));
        return;
      }
      if (jobsGetStatusOverride > 0) {
        res.writeHead(jobsGetStatusOverride, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Simulated jobs status failure" }));
        return;
      }
      if (jobsGetBodyOverride !== null) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(jobsGetBodyOverride));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          duplicateDetection: mockDuplicateQueueState,
          smartSearch: {
            jobCounts: { active: 0, waiting: 0, delayed: 0, completed: 40, failed: 0, paused: 0 },
            queueStatus: { isActive: false, isPaused: false },
          },
        })
      );
      return;
    }
    if (urlObj.pathname === "/api/jobs/duplicateDetection" && req.method === "PUT") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (!systemConfigAdminAllowed || apiKey !== OWNER_KEY) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Forbidden: missing job.create", statusCode: 403 }));
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        duplicateJobCommands.push(structuredClone(parsed));
        if (jobPutStatusOverride > 0) {
          const code = jobPutStatusOverride;
          jobPutStatusOverride = 0;
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Simulated uncertain job command failure" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(mockDuplicateQueueState));
      });
      return;
    }

    if (urlObj.pathname === "/api/people" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ total: mockPeople.length, people: mockPeople }));
      return;
    }
    if (urlObj.pathname === "/api/people" && req.method === "PUT") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (/^\/api\/people\/[^/]+\/merge$/.test(urlObj.pathname) && req.method === "POST") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "merged", success: true }]));
      });
      return;
    }
    const personThumbMatch = urlObj.pathname.match(/^\/api\/people\/([^/]+)\/thumbnail$/);
    if (personThumbMatch && req.method === "GET") {
      const buf = getThumbPng(0);
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(buf.length) });
      res.end(buf);
      return;
    }
    const personMatch = urlObj.pathname.match(/^\/api\/people\/([^/]+)$/);
    if (personMatch && req.method === "PUT") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const p = mockPeople.find((x) => x.id === personMatch[1]);
        if (p && typeof parsed.name === "string") p.name = parsed.name;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(p || { id: personMatch[1], name: parsed.name || "" }));
      });
      return;
    }
    if (urlObj.pathname === "/api/partners" && req.method === "GET") {
      const dir = urlObj.searchParams.get("direction");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(dir === "shared-with" ? mockPartnersWith : mockPartnersBy));
      return;
    }
    if (urlObj.pathname === "/api/partners" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const item = { id: parsed.sharedWithId, name: "Family Member", email: "family@example.com", inTimeline: false };
        if (!mockPartnersBy.some((x) => x.id === item.id)) mockPartnersBy.push(item);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(item));
      });
      return;
    }
    const partnerIdMatch = urlObj.pathname.match(/^\/api\/partners\/([^/]+)$/);
    if (partnerIdMatch && req.method === "PUT") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const p = mockPartnersWith.find((x) => x.id === partnerIdMatch[1]);
        if (p) p.inTimeline = Boolean(parsed.inTimeline);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(p || { id: partnerIdMatch[1], inTimeline: Boolean(parsed.inTimeline) }));
      });
      return;
    }
    if (partnerIdMatch && req.method === "DELETE") {
      const idx = mockPartnersBy.findIndex((x) => x.id === partnerIdMatch[1]);
      if (idx >= 0) mockPartnersBy.splice(idx, 1);
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlObj.pathname === "/api/assets" && req.method === "DELETE") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let parsed = null;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {}
        deleteRequests.push({ apiKey, body: parsed });
        if (deleteResponseOverride) {
          const ov = typeof deleteResponseOverride === "function" ? deleteResponseOverride(parsed, deleteRequests.length) : deleteResponseOverride;
          if (ov) {
            res.writeHead(ov.status || 500, { "Content-Type": "application/json" });
            res.end(JSON.stringify(ov.body || { message: `Simulated Immich delete ${ov.status || 500}` }));
            return;
          }
        }
        if (typeof deleteFailurePredicate === "function" && deleteFailurePredicate(parsed, deleteRequests.length)) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Simulated Immich batch failure" }));
          return;
        }
        if (trashOnDelete && parsed && Array.isArray(parsed.ids)) {
          for (const id of parsed.ids) trashedAssetIds.add(String(id));
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }

    if (urlObj.pathname === "/api/assets" && req.method === "POST") {
      if (uploadRedirectTarget === "assets_post") {
        req.resume();
        req.on("end", () => {
          res.writeHead(302, { Location: `${redirectTrapUrl}/steal-assets-post` });
          res.end();
        });
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        const id = `asset-ci-${mockUploads.length + 1}`;
        mockUploads.push({ id, bodyLen: buf.length, snippet: buf.toString("utf8").slice(0, 600) });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id, status: "created" }));
      });
      return;
    }

    if (req.method === "PUT" && /^\/api\/albums\/[^/]+\/assets$/.test(urlObj.pathname)) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (uploadRedirectTarget === "album_assets_put") {
          res.writeHead(302, { Location: `${redirectTrapUrl}/steal-album-assets-put` });
          res.end();
          return;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        const reqIds = parsed && Array.isArray(parsed.ids) ? parsed.ids : [];
        const receipts = reqIds.length > 0 ? reqIds.map((id) => ({ id: String(id), success: true })) : [{ id: "ok", success: true }];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(receipts));
      });
      return;
    }

    const findUpstreamVisibleAsset = (id, allowSharedAlbumCover = false) => {
      const own = assets.find((a) => a.id === id);
      if (own) return { ...own, ownerId: keyOwnerId };
      if (apiKey === RESTRICTED_KEY) {
        const shared = sharedToRestrictedAssets.find((a) => a.id === id);
        if (shared) return shared;
        if (allowSharedAlbumCover) {
          for (const alb of extraAlbumsById.values()) {
            if (
              alb &&
              alb.albumThumbnailAssetId === id &&
              Array.isArray(alb.albumUsers) &&
              alb.albumUsers.some((u) => u && u.user && u.user.id === keyOwnerId)
            ) {
              const o = ownerAssets.find((a) => a.id === id);
              if (o) return { ...o, ownerId: "immich-u-1" };
            }
          }
        }
      }
      if (apiKey === OWNER_KEY) {
        const sharedOwn = sharedToRestrictedAssets.find((a) => a.id === id);
        if (sharedOwn) return sharedOwn;
      }
      return null;
    };

    if (urlObj.pathname === "/api/timeline/buckets") {
      if (timelineMode === "redirect") {
        timelineMode = null;
        res.writeHead(302, { Location: `${redirectTrapUrl}/steal-buckets` });
        res.end();
        return;
      }
      if (timelineMode === "oversized-json") {
        timelineMode = null;
        res.writeHead(200, { "Content-Type": "application/json" });
        const pad = "x".repeat(64 * 1024);
        res.write("[");
        for (let i = 0; i < 80; i++) {
          res.write(`${i > 0 ? "," : ""}{"timeBucket":"2026-12-01","count":1,"pad":"${pad}"}`);
        }
        res.end("]");
        return;
      }
      if (timelineMode === "mixed-owners" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ timeBucket: "2026-12-01", count: 5 }]));
        return;
      }
      if ((timelineMode === "columnar-no-owner" || timelineMode === "row-shaped-mixed-owners") && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ timeBucket: "2026-12-01", count: 4 }]));
        return;
      }
      if (timelineMode === "huge-bucket" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { timeBucket: "2026-12-01", count: 600 },
            { timeBucket: "2026-11-01", count: 2 },
          ])
        );
        return;
      }
      if (timelineMode === "missing-target-with-older" && apiKey === OWNER_KEY) {
        // Bucket 2026-09-01 disappeared while older bucket 2026-08-01 STILL exists!
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { timeBucket: "2026-12-01", count: 1 },
            { timeBucket: "2026-11-01", count: 1 },
            { timeBucket: "2026-10-01", count: 1 },
            { timeBucket: "2026-08-01", count: 1 },
          ])
        );
        return;
      }
      if (timelineMode === "buckets-non-array" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unexpected_object", buckets: [] }));
        return;
      }
      if (timelineMode === "buckets-illegal-entry" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { timeBucket: "2026-12-01", count: 1 },
            { timeBucket: "not-a-valid-date", count: -3 },
          ])
        );
        return;
      }
      if (timelineMode === "bucket-invalid-payload" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ timeBucket: "2026-12-01", count: 1 }]));
        return;
      }
      if (
        (timelineMode === "continuation-row-malformed" ||
          timelineMode === "continuation-row-missing-owner" ||
          timelineMode === "continuation-columnar-no-owner" ||
          timelineMode === "continuation-columnar-mismatched-len" ||
          timelineMode === "continuation-columnar-invalid-owner" ||
          timelineMode === "continuation-columnar-missing-is-image" ||
          timelineMode === "continuation-legit-empty-row" ||
          timelineMode === "continuation-legit-empty-columnar" ||
          timelineMode === "continuation-legit-filtered-row" ||
          timelineMode === "continuation-legit-filtered-columnar") &&
        apiKey === OWNER_KEY
      ) {
        // Two-page catalog: 2026-12-01, 2026-11-01, 2026-10-01 on page 1 -> nextBucket=2026-09-01 (last bucket)
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { timeBucket: "2026-12-01", count: 1 },
            { timeBucket: "2026-11-01", count: 1 },
            { timeBucket: "2026-10-01", count: 1 },
            { timeBucket: "2026-09-01", count: 2 },
          ])
        );
        return;
      }
      const counts = new Map();
      for (const a of assets) {
        if (trashedAssetIds.has(a.id)) continue;
        counts.set(a.bucket, (counts.get(a.bucket) || 0) + 1);
      }
      const buckets = Array.from(counts.entries())
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([timeBucket, count]) => ({ timeBucket, count }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buckets));
      return;
    }

    if (urlObj.pathname === "/api/timeline/bucket") {
      const tb = urlObj.searchParams.get("timeBucket") || "";
      if (timelineMode === "bucket-invalid-payload" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ unexpected: "not-row-array-and-no-id-column" }));
        return;
      }
      if (tb === "2026-09-01" && apiKey === OWNER_KEY) {
        if (timelineMode === "continuation-row-malformed") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([{ id: "not-a-uuid" }, { id: "77777777-7777-4777-8777-000000000901" }]));
          return;
        }
        if (timelineMode === "continuation-row-missing-owner") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: "77777777-7777-4777-8777-000000000902",
                isImage: true,
                isTrashed: false,
                fileCreatedAt: "2026-09-10T10:00:00.000",
              },
            ])
          );
          return;
        }
        if (timelineMode === "continuation-columnar-no-owner") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: ["77777777-7777-4777-8777-000000000903"],
              isImage: [true],
              isTrashed: [false],
              ratio: [1.0],
              fileCreatedAt: ["2026-09-10T10:00:00.000"],
            })
          );
          return;
        }
        if (timelineMode === "continuation-columnar-mismatched-len") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: [
                "77777777-7777-4777-8777-000000000904",
                "77777777-7777-4777-8777-000000000905",
              ],
              ownerId: ["immich-u-1"],
              isImage: [true, true],
            })
          );
          return;
        }
        if (timelineMode === "continuation-columnar-invalid-owner") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: [
                "77777777-7777-4777-8777-000000000906",
                "77777777-7777-4777-8777-000000000907",
              ],
              ownerId: ["immich-u-1", null],
              isImage: [true, true],
            })
          );
          return;
        }
        if (timelineMode === "continuation-columnar-missing-is-image") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: ["77777777-7777-4777-8777-000000000908"],
              ownerId: ["immich-u-1"],
            })
          );
          return;
        }
        if (timelineMode === "continuation-legit-empty-row") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([]));
          return;
        }
        if (timelineMode === "continuation-legit-empty-columnar") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: [], ownerId: [], isImage: [] }));
          return;
        }
        if (timelineMode === "continuation-legit-filtered-row") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: "77777777-7777-4777-8777-000000000909",
                ownerId: "immich-u-2",
                isImage: true,
                isTrashed: false,
                fileCreatedAt: "2026-09-10T10:00:00.000",
              },
              {
                id: "77777777-7777-4777-8777-000000000910",
                ownerId: "immich-u-1",
                isImage: true,
                isTrashed: true,
                fileCreatedAt: "2026-09-09T10:00:00.000",
              },
            ])
          );
          return;
        }
        if (timelineMode === "continuation-legit-filtered-columnar") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: [
                "77777777-7777-4777-8777-000000000911",
                "77777777-7777-4777-8777-000000000912",
              ],
              ownerId: ["immich-u-2", "immich-u-1"],
              isImage: [true, true],
              isTrashed: [false, true],
              ratio: [1.0, 1.0],
              fileCreatedAt: ["2026-09-10T10:00:00.000", "2026-09-09T10:00:00.000"],
            })
          );
          return;
        }
      }
      if (timelineMode === "missing-target-with-older" && apiKey === OWNER_KEY && tb === "2026-08-01") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: ["77777777-7777-4777-8777-000000000801"],
            ownerId: ["immich-u-1"],
            isImage: [true],
            isTrashed: [false],
            ratio: [1.0],
            fileCreatedAt: ["2026-08-15T10:00:00.000"],
            createdAt: ["2026-08-15T10:00:00.000"],
          })
        );
        return;
      }
      if (timelineMode === "mixed-owners" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: [
              "77777777-7777-4777-8777-000000000001",
              "77777777-7777-4777-8777-000000000002",
              "77777777-7777-4777-8777-000000000003",
              "77777777-7777-4777-8777-000000000004",
              "77777777-7777-4777-8777-000000000005",
            ],
            ownerId: ["immich-u-1", "immich-u-2", null, "", 12345],
            isImage: [true, true, true, true, true],
            isTrashed: [false, false, false, false, false],
            ratio: [1.0, 1.0, 1.0, 1.0, 1.0],
            fileCreatedAt: [
              "2026-12-07T10:00:00.000",
              "2026-12-06T10:00:00.000",
              "2026-12-05T10:00:00.000",
              "2026-12-04T10:00:00.000",
              "2026-12-03T10:00:00.000",
            ],
            createdAt: [
              "2026-12-07T10:00:00.000",
              "2026-12-06T10:00:00.000",
              "2026-12-05T10:00:00.000",
              "2026-12-04T10:00:00.000",
              "2026-12-03T10:00:00.000",
            ],
          })
        );
        return;
      }
      if (timelineMode === "columnar-no-owner" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: [
              "77777777-7777-4777-8777-000000000011",
              "77777777-7777-4777-8777-000000000012",
            ],
            isImage: [true, true],
            isTrashed: [false, false],
            ratio: [1.0, 1.0],
            fileCreatedAt: ["2026-12-07T10:00:00.000", "2026-12-06T10:00:00.000"],
            createdAt: ["2026-12-07T10:00:00.000", "2026-12-06T10:00:00.000"],
          })
        );
        return;
      }
      if (timelineMode === "row-shaped-mixed-owners" && apiKey === OWNER_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "77777777-7777-4777-8777-000000000021",
              ownerId: "immich-u-1",
              isImage: true,
              isTrashed: false,
              ratio: 1.0,
              fileCreatedAt: "2026-12-07T10:00:00.000",
            },
            {
              id: "77777777-7777-4777-8777-000000000022",
              // ownerId omitted entirely!
              isImage: true,
              isTrashed: false,
              ratio: 1.0,
              fileCreatedAt: "2026-12-06T10:00:00.000",
            },
            {
              id: "77777777-7777-4777-8777-000000000023",
              ownerId: "immich-u-2",
              isImage: true,
              isTrashed: false,
              ratio: 1.0,
              fileCreatedAt: "2026-12-05T10:00:00.000",
            },
            {
              id: "77777777-7777-4777-8777-000000000024",
              ownerId: "",
              isImage: true,
              isTrashed: false,
              ratio: 1.0,
              fileCreatedAt: "2026-12-04T10:00:00.000",
            },
          ])
        );
        return;
      }
      if (timelineMode === "huge-bucket" && apiKey === OWNER_KEY) {
        if (tb === "2026-12-01") {
          const count = 600;
          const ids = [];
          const ownerIds = [];
          const isImage = [];
          const ratios = [];
          const dates = [];
          for (let i = 0; i < count; i++) {
            const hex = i.toString(16).padStart(12, "0");
            ids.push(`99999999-9999-4999-8999-${hex}`);
            ownerIds.push("immich-u-1");
            isImage.push(true);
            ratios.push(1.0);
            dates.push(`${tb}T12:00:00.000`);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: ids, ownerId: ownerIds, isImage, ratio: ratios, fileCreatedAt: dates, createdAt: dates }));
          return;
        }
        if (tb === "2026-11-01") {
          const ids = [
            "88888888-8888-4888-8888-000000000001",
            "88888888-8888-4888-8888-000000000002",
          ];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: ids,
              ownerId: ["immich-u-1", "immich-u-1"],
              isImage: [true, true],
              ratio: [1.0, 1.0],
              fileCreatedAt: ["2026-11-10T12:00:00.000", "2026-11-09T12:00:00.000"],
              createdAt: ["2026-11-10T12:00:00.000", "2026-11-09T12:00:00.000"],
            })
          );
          return;
        }
      }
      const list = assets.filter((a) => a.bucket === tb && !trashedAssetIds.has(a.id));
      // Immich v3.4.2 columnar response format
      const columnar = {
        id: list.map((a) => a.id),
        ownerId: list.map(() => keyOwnerId),
        ratio: list.map((a) => a.ratio),
        isFavorite: list.map((_, idx) => idx === 0),
        visibility: list.map(() => "timeline"),
        isTrashed: list.map(() => false),
        isImage: list.map((a) => a.isImage),
        thumbhash: list.map(() => "mockThumbHash=="),
        createdAt: list.map((a) => a.fileCreatedAt),
        fileCreatedAt: list.map((a) => a.fileCreatedAt),
        localOffsetHours: list.map((a) => a.localOffsetHours),
        duration: list.map((a) => a.duration),
        livePhotoVideoId: list.map(() => null),
        projectionType: list.map(() => null),
        status: list.map(() => "active"),
        city: list.map((a) => a.city),
        country: list.map((a) => a.country),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(columnar));
      return;
    }

    const assetMetaMatch = urlObj.pathname.match(/^\/api\/assets\/([^/]+)$/);
    if (assetMetaMatch && typeof assetMetaHook === "function") {
      const handled = await assetMetaHook({ id: assetMetaMatch[1], apiKey, req, res });
      if (handled || res.writableEnded) return;
    }
    if (assetMetaMatch) {
      const id = assetMetaMatch[1];
      const ownerSpecials = new Set([
        SPECIAL_ASSETS.ADVERSARIAL_FILENAME,
        SPECIAL_ASSETS.UNICODE_BOUNDARY,
        SPECIAL_ASSETS.REDIRECT_TRAP,
        SPECIAL_ASSETS.STREAM_DELAYED,
        SPECIAL_ASSETS.STREAM_DISCONNECT,
        SPECIAL_ASSETS.STREAM_STALL,
        SPECIAL_ASSETS.STREAM_SLOW_CLIENT,
        SPECIAL_ASSETS.LONG_CJK_FILENAME,
        SPECIAL_ASSETS.LONG_EMOJI_FILENAME,
        SPECIAL_ASSETS.GZIP_UPSTREAM,
        SPECIAL_ASSETS.UNSUPPORTED_CODING,
        SPECIAL_ASSETS.MIXED_CODING_CHAIN,
        SPECIAL_ASSETS.IDENTITY_CODING_CHAIN,
      ]);
      if (apiKey === OWNER_KEY && ownerSpecials.has(id)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            ownerId: "immich-u-1",
            isTrashed: false,
            type: id.includes("94") || id.includes("95") || id.includes("96") || id.includes("99") ? "VIDEO" : "IMAGE",
            originalFileName: `special-${id}.bin`,
            checksum: mockAssetChecksum(id),
          })
        );
        return;
      }
      const visible = findUpstreamVisibleAsset(id);
      if (!visible) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Asset not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: visible.id,
          ownerId: visible.ownerId,
          isTrashed: trashedAssetIds.has(visible.id),
          type: visible.isImage ? "IMAGE" : "VIDEO",
          originalFileName: visible.filename,
          checksum: mockAssetChecksum(visible.id),
        })
      );
      return;
    }

    const thumbMatch = urlObj.pathname.match(/^\/api\/assets\/([^/]+)\/thumbnail$/);
    if (thumbMatch) {
      const id = thumbMatch[1];
      if (typeof assetThumbHook === "function") {
        const handled = await assetThumbHook({ id, urlObj, req, res, keyOwnerId, apiKey });
        if (handled) return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.REDIRECT_TRAP) {
        res.writeHead(302, { Location: `${redirectTrapUrl}/steal-thumb` });
        res.end();
        return;
      }
      const asset = findUpstreamVisibleAsset(id, true);
      if (!asset) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Asset not found" }));
        return;
      }
      const size = urlObj.searchParams.get("size") || "thumbnail";
      const etag = `"mock-${asset.id}-${size}"`;
      if (!omitThumbEtag && req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }
      const buf = size === "preview" ? getPreviewPng(asset.palette) : getThumbPng(asset.palette);
      const extraThumbHeaders = omitThumbEtag
        ? { "Cache-Control": "private, max-age=86400, no-transform" }
        : { ETag: etag, "Cache-Control": "private, max-age=86400, no-transform" };
      sendBufferWithRange(req, res, buf, "image/png", extraThumbHeaders);
      return;
    }

    const videoMatch = urlObj.pathname.match(/^\/api\/assets\/([^/]+)\/video\/playback$/);
    if (videoMatch) {
      const id = videoMatch[1];
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.REDIRECT_TRAP) {
        res.writeHead(302, { Location: `${redirectTrapUrl}/steal-video` });
        res.end();
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.STREAM_DELAYED) {
        const ev = { chunk1SentAt: Date.now(), chunk2SentAt: null, finishedAt: null };
        streamEvents.push(ev);
        res.writeHead(200, { "Content-Type": "video/mp4", "Transfer-Encoding": "chunked" });
        res.flushHeaders();
        res.write(Buffer.alloc(1024, 0x41));
        const t = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            ev.chunk2SentAt = Date.now();
            res.write(Buffer.alloc(1024, 0x42));
            res.end(() => {
              ev.finishedAt = Date.now();
            });
          }
        }, 450);
        res.on("close", () => clearTimeout(t));
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.STREAM_DISCONNECT) {
        const ev = { startedAt: Date.now(), closedAt: null, completed: false };
        disconnectEvents.push(ev);
        res.writeHead(200, { "Content-Type": "video/mp4", "Transfer-Encoding": "chunked" });
        res.flushHeaders();
        res.write(Buffer.alloc(1024, 0x43));
        const safety = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            ev.completed = true;
            res.end(Buffer.alloc(1024, 0x44));
          }
        }, 5000);
        res.on("close", () => {
          clearTimeout(safety);
          if (!ev.closedAt) ev.closedAt = Date.now();
        });
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.STREAM_STALL) {
        res.writeHead(200, { "Content-Type": "video/mp4", "Transfer-Encoding": "chunked" });
        res.flushHeaders();
        res.write(Buffer.alloc(512, 0x45));
        const safety = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) res.end();
        }, 10000);
        res.on("close", () => clearTimeout(safety));
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.STREAM_SLOW_CLIENT) {
        const ev = { startedAt: Date.now(), closedAt: null, completed: false, bytesWritten: 0 };
        slowClientEvents.push(ev);
        res.writeHead(200, { "Content-Type": "video/mp4", "Transfer-Encoding": "chunked" });
        res.flushHeaders();
        const chunk = Buffer.alloc(64 * 1024, 0x5a);
        const maxChunks = 1024; // 64 MB - far larger than TCP + Node send buffers
        let sent = 0;
        let stopped = false;
        const pump = () => {
          while (!stopped && !res.destroyed && !res.writableEnded && sent < maxChunks) {
            sent++;
            ev.bytesWritten += chunk.length;
            if (!res.write(chunk)) {
              res.once("drain", pump);
              return;
            }
          }
          if (!stopped && !res.destroyed && !res.writableEnded && sent >= maxChunks) {
            ev.completed = true;
            res.end();
          }
        };
        res.on("close", () => {
          stopped = true;
          if (!ev.closedAt) ev.closedAt = Date.now();
        });
        pump();
        return;
      }
      const asset = findUpstreamVisibleAsset(id);
      if (!asset || asset.isImage) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Video not found" }));
        return;
      }
      sendBufferWithRange(req, res, videoBytes, "video/mp4", {
        ETag: `"mock-video-${asset.id}"`,
      });
      return;
    }

    const origMatch = urlObj.pathname.match(/^\/api\/assets\/([^/]+)\/original$/);
    if (origMatch) {
      const id = origMatch[1];
      if (!canDownloadOriginal) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Missing required permission: asset.download" }));
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.REDIRECT_TRAP) {
        res.writeHead(302, { Location: `${redirectTrapUrl}/steal-orig` });
        res.end();
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.ADVERSARIAL_FILENAME) {
        const buf = getPreviewPng(0);
        sendBufferWithRange(req, res, buf, "image/png", {
          ETag: `"mock-orig-adv"`,
          "Content-Disposition": 'inline; filename="../../evil\\"bad;name:*.png"',
        });
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.UNICODE_BOUNDARY) {
        const buf = getPreviewPng(1);
        const boundaryName = "a".repeat(175) + "🎉🎊.png";
        sendBufferWithRange(req, res, buf, "image/png", {
          ETag: `"mock-orig-unicode"`,
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(boundaryName)}`,
        });
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.LONG_CJK_FILENAME) {
        const buf = getPreviewPng(2);
        const longCjk = "家庭旅行高清照片".repeat(25) + ".png"; // 200 CJK chars = 600+ UTF-8 bytes
        sendBufferWithRange(req, res, buf, "image/png", {
          ETag: `"mock-orig-cjk"`,
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(longCjk)}`,
        });
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.GZIP_UPSTREAM) {
        const plain = getPreviewPng(4);
        const gz = zlib.gzipSync(plain);
        if (req.headers.range) {
          res.writeHead(206, {
            "Content-Type": "image/png",
            "Content-Encoding": "gzip",
            "Content-Length": String(gz.length),
            "Content-Range": `bytes 0-${gz.length - 1}/${gz.length}`,
            "Accept-Ranges": "bytes",
          });
          res.end(gz);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Encoding": "gzip",
          "Content-Length": String(gz.length),
          "Accept-Ranges": "bytes",
          ETag: '"mock-orig-gzip"',
          "Content-Disposition": 'inline; filename="gzipped.png"',
        });
        res.end(gz);
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.UNSUPPORTED_CODING) {
        const raw = Buffer.from("compressed-custom-bytes");
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Encoding": "compress",
          "Content-Length": String(raw.length),
        });
        res.end(raw);
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.MIXED_CODING_CHAIN) {
        const gz = zlib.gzipSync(getPreviewPng(4));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Encoding": "gzip, custom",
          "Content-Length": String(gz.length),
        });
        res.end(gz);
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.IDENTITY_CODING_CHAIN) {
        const gz = zlib.gzipSync(getPreviewPng(4));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Encoding": "gzip, identity",
          "Content-Length": String(gz.length),
        });
        res.end(gz);
        return;
      }
      if (apiKey === OWNER_KEY && id === SPECIAL_ASSETS.LONG_EMOJI_FILENAME) {
        const buf = getPreviewPng(3);
        const longEmoji = "🎉🌸🏖️".repeat(30) + ".jpg"; // >360 UTF-8 bytes
        sendBufferWithRange(req, res, buf, "image/jpeg", {
          ETag: `"mock-orig-emoji"`,
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(longEmoji)}`,
        });
        return;
      }
      const asset = findUpstreamVisibleAsset(id);
      if (!asset) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Asset not found" }));
        return;
      }
      const buf = asset.isImage ? getPreviewPng(asset.palette) : videoBytes;
      const ct = asset.isImage ? "image/png" : "video/mp4";
      sendBufferWithRange(req, res, buf, ct, {
        ETag: `"mock-orig-${asset.id}"`,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(asset.filename)}`,
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Not found" }));
  });

  const port = await getFreePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${port}`,
    ownerKey: OWNER_KEY,
    restrictedKey: RESTRICTED_KEY,
    legacyKey: LEGACY_KEY,
    reusedOldKey: REUSED_OLD_KEY,
    uploadOnlyKey: UPLOAD_ONLY_KEY,
    bindableKey: BINDABLE_KEY,
    privateAlbumId: MOCK_ALBUM_UUID,
    sharedAlbumId: MOCK_SHARED_ALBUM_UUID,
    setKeyUserReadAllowed(key, allowed) {
      if (allowed) keysWithoutUserRead.delete(key);
      else keysWithoutUserRead.add(key);
    },
    ownerAssets,
    restrictedAssets,
    legacyAssets,
    videoBytesLength: videoBytes.length,
    videoBytes,
    gzipExpectedBytes: getPreviewPng(4),
    requestLog,
    deleteRequests,
    setDeleteFailurePredicate(fn) {
      deleteFailurePredicate = fn || null;
    },
    setDeleteResponseOverride(val) {
      deleteResponseOverride = val || null;
    },
    setTrashOnDelete(enabled) {
      trashOnDelete = Boolean(enabled);
      trashedAssetIds.clear();
    },
    setEmptyTrashResponseOverride(val) {
      emptyTrashResponseOverride = val || null;
    },
    streamEvents,
    disconnectEvents,
    slowClientEvents,
    redirectTrapHits,
    setNextTimelineMode(mode) {
      timelineMode = mode;
    },
    setUploadRedirectTarget(target) {
      uploadRedirectTarget = target;
    },
    setAlbumsGetHook(fn) {
      albumsGetHook = fn || null;
    },
    addMockAlbum(album) {
      if (album && album.id && !mockAlbums.some((a) => a.id === album.id)) mockAlbums.push(album);
    },
    removeMockAlbum(albumId) {
      const idx = mockAlbums.findIndex((a) => a.id === albumId);
      if (idx >= 0) mockAlbums.splice(idx, 1);
    },
    setMemoriesGetHook(fn) {
      memoriesGetHook = fn || null;
    },
    setAssetThumbHook(fn) {
      assetThumbHook = fn || null;
    },
    setAssetMetaHook(fn) {
      assetMetaHook = fn || null;
    },
    assetChecksum: mockAssetChecksum,
    setOmitThumbEtag(val) {
      omitThumbEtag = Boolean(val);
    },
    setSharedAlbumMember(albumId, memberId, allowed) {
      const alb = extraAlbumsById.get(albumId) || mockAlbums.find((a) => a.id === albumId);
      if (!alb) return;
      alb.albumUsers = Array.isArray(alb.albumUsers) ? alb.albumUsers : [];
      if (allowed) {
        if (!alb.albumUsers.some((u) => u && u.user && u.user.id === memberId)) {
          alb.albumUsers.push({ user: { id: memberId, name: memberId, email: `${memberId}@example.com` }, role: "viewer" });
        }
      } else {
        alb.albumUsers = alb.albumUsers.filter((u) => !(u && u.user && u.user.id === memberId));
      }
    },
    getSystemConfig() {
      return structuredClone(mockSystemConfig);
    },
    setSystemConfig(next) {
      mockSystemConfig = structuredClone(next);
    },
    systemConfigPutHistory,
    duplicateJobCommands,
    setDuplicateQueueState(next) {
      mockDuplicateQueueState = structuredClone(next);
    },
    setSystemConfigAdminAllowed(allowed) {
      systemConfigAdminAllowed = Boolean(allowed);
    },
    setSystemConfigPutMode(mode) {
      systemConfigPutMode = mode || "normal";
    },
    setJobsGetStatusOverride(code) {
      jobsGetStatusOverride = Number(code || 0);
    },
    setJobsGetBodyOverride(body) {
      jobsGetBodyOverride = body === undefined ? null : body;
    },
    setJobPutStatusOverride(code) {
      jobPutStatusOverride = Number(code || 0);
    },
    close() {
      const p1 = new Promise((resolve) => server.close(() => resolve()));
      const p2 = new Promise((resolve) => redirectTrapServer.close(() => resolve()));
      server.closeAllConnections?.();
      redirectTrapServer.closeAllConnections?.();
      return Promise.all([p1, p2]);
    },
  };
}

// Caddy-equivalent front door for tests: /api/shares* goes through forward_auth (family-hub
// /_auth/api with X-Forwarded-Uri incl. the raw query) and then to the Pingvin upstream, everything
// else to family-hub. Bodies are streamed as bytes, so uploads, downloads and ZIPs stay binary-exact.
export async function startCaddyEquivalentProxy(ctx) {
  const forward = (targetBase, req, res, bodyBuf, extraHeaders) =>
    new Promise((resolve) => {
      const target = new URL(req.url || "/", targetBase);
      const headers = { ...req.headers, ...(extraHeaders || {}) };
      delete headers.host;
      headers["content-length"] = String(bodyBuf.length);
      if (!bodyBuf.length && (req.method === "GET" || req.method === "HEAD")) delete headers["content-length"];
      const upReq = http.request(
        { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
          upRes.on("end", resolve);
        }
      );
      upReq.on("error", (err) => {
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "proxy_error", message: err.message }));
        resolve();
      });
      upReq.end(bodyBuf);
    });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const bodyBuf = Buffer.concat(chunks);
      const urlPath = req.url || "/";
      if (/^\/+api\/+shares(\/|$|\?)/i.test(urlPath)) {
        const authHeaders = { "X-Forwarded-Uri": urlPath, "X-Forwarded-Method": req.method };
        if (req.headers.cookie) authHeaders.Cookie = req.headers.cookie;
        for (const h of ["x-upload-attempt-id", "x-reclaim-attempt-id", "x-reclaim-created-at", "x-reclaim-mode"]) {
          if (req.headers[h]) authHeaders[h] = req.headers[h];
        }
        let authRes;
        try {
          authRes = await fetch(`${ctx.baseUrl}/_auth/api`, { method: "GET", headers: authHeaders });
        } catch (err) {
          res.writeHead(502, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "auth_unreachable", message: err.message }));
        }
        if (authRes.status < 200 || authRes.status > 299) {
          const text = await authRes.text();
          res.writeHead(authRes.status, { "Content-Type": authRes.headers.get("content-type") || "application/json" });
          return res.end(text);
        }
        const copied = {};
        for (const h of ["x-family-user", "x-family-visibility"]) {
          const v = authRes.headers.get(h);
          if (v) copied[h] = v;
        }
        return forward(ctx.mockPingvin.url, req, res, bodyBuf, copied);
      }
      return forward(ctx.baseUrl, req, res, bodyBuf);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      const p = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
      return p;
    },
  };
}

// === Mock Artifact Host（贴近 relay-artifact-host v1.2.0 的个人部署令牌自助接口）===
// 生产中由 Caddy 把 /api/artifact-host/* 同源反代到独立服务，复用门户登录 Cookie；这里用纯函数实现同样的契约，
// 既可挂成真实 HTTP 服务（契约测试），也可在 Playwright 中经 route 同源转发（浏览器 E2E）。
//   GET  /api/artifact-host/my-token        → 200 { hasToken, prefix, createdAt, lastUsedAt, owner, user }，从不返回明文；未登录 401
//   POST /api/artifact-host/my-token/rotate → 同源 Origin/Referer + (X-Requested-With: fetch 或 Sec-Fetch-Site: same-origin)，
//        生成 mhk_<64 hex>、立即作废旧令牌，仅本次以 Cache-Control: no-store 返回 { token, prefix, createdAt, owner, envTemplate }
// setMode("disabled") 模拟未启用托管：与 Caddyfile 的兜底一致，/api/artifact-host/* 一律回 404。
export const ARTIFACT_HOST_TOKEN_RE = /^mhk_[0-9a-f]{64}$/;

export function createMockArtifactHost({ users = [], publicOrigin = "" } = {}) {
  const usersById = new Map(users.map((u) => [String(u.id), u]));
  const tokens = new Map(); // userId -> { hash, prefix, createdAt, lastUsedAt }
  const requests = [];
  const statusOverrides = new Map(); // "my-token" | "rotate" -> { status, body, times }
  let mode = "enabled";
  let omitEnvTemplate = false;

  const sha256 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
  const lowerHeaders = (headers) =>
    Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v)]));
  const json = (status, body, extra = {}) => ({
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
    body: JSON.stringify(body),
  });

  function readCookie(headers, name) {
    for (const part of String(headers.cookie || "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
    }
    return "";
  }

  function authUser(headers) {
    const raw = readCookie(headers, "access_token");
    if (!raw) return null;
    try {
      const payload = jwt.verify(raw, JWT_SECRET, { algorithms: ["HS256"] });
      return usersById.get(String(payload.sub)) || null;
    } catch {
      return null;
    }
  }

  function expectedOrigin(headers) {
    if (publicOrigin) return publicOrigin.replace(/\/+$/, "");
    return headers.host ? `${headers["x-forwarded-proto"] || "http"}://${headers.host}` : "";
  }

  function csrfOk(headers) {
    const expected = expectedOrigin(headers);
    let source = headers.origin || "";
    if (!source && headers.referer) {
      try {
        source = new URL(headers.referer).origin;
      } catch {
        source = "";
      }
    }
    if (!expected || !source || source !== expected) return false;
    return (
      String(headers["x-requested-with"] || "").toLowerCase() === "fetch" ||
      String(headers["sec-fetch-site"] || "").toLowerCase() === "same-origin"
    );
  }

  const ownerOf = (u) => String(u.email || u.username || u.id).toLowerCase();
  const publicUser = (u) => ({ id: u.id, username: u.username, email: u.email, displayName: u.displayName || u.username });

  function takeOverride(kind) {
    const o = statusOverrides.get(kind);
    if (!o) return null;
    o.times -= 1;
    if (o.times <= 0) statusOverrides.delete(kind);
    return o;
  }

  function handle({ method = "GET", path: reqPath = "/", headers: rawHeaders = {} } = {}) {
    const headers = lowerHeaders(rawHeaders);
    const pathname = String(reqPath).split("?")[0];
    const kind =
      pathname === "/api/artifact-host/my-token" ? "my-token" : pathname === "/api/artifact-host/my-token/rotate" ? "rotate" : "";
    requests.push({ method: String(method).toUpperCase(), path: pathname, kind, headers });
    if (mode === "disabled" || !pathname.startsWith("/api/artifact-host")) {
      return { status: 404, headers: { "content-type": "text/plain; charset=utf-8" }, body: "Hosted artifacts module is disabled" };
    }
    const override = kind ? takeOverride(kind) : null;
    if (override) {
      if (override.body === undefined) {
        return json(override.status, { statusCode: override.status, error: "mock_failure", message: `模拟故障 ${override.status}` });
      }
      return {
        status: override.status,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        body: typeof override.body === "string" ? override.body : JSON.stringify(override.body),
      };
    }
    if (!kind) return json(404, { statusCode: 404, error: "not_found" });
    const expectedMethod = kind === "rotate" ? "POST" : "GET";
    if (String(method).toUpperCase() !== expectedMethod) {
      return json(405, { statusCode: 405, error: "method_not_allowed" }, { allow: expectedMethod });
    }
    const user = authUser(headers);
    if (!user) return json(401, { statusCode: 401, error: "unauthorized", message: "请先登录" });
    if (kind === "my-token") {
      const rec = tokens.get(user.id);
      return json(200, {
        hasToken: Boolean(rec),
        prefix: rec ? rec.prefix : null,
        createdAt: rec ? rec.createdAt : null,
        lastUsedAt: rec ? rec.lastUsedAt : null,
        owner: ownerOf(user),
        user: publicUser(user),
      });
    }
    if (!csrfOk(headers)) {
      return json(403, { statusCode: 403, error: "csrf_rejected", message: "请求来源校验失败，请从门户设置页重试" });
    }
    const token = `mhk_${crypto.randomBytes(32).toString("hex")}`;
    const rec = { hash: sha256(token), prefix: token.slice(0, 8), createdAt: new Date().toISOString(), lastUsedAt: null };
    tokens.set(user.id, rec);
    const body = { token, prefix: rec.prefix, createdAt: rec.createdAt, owner: ownerOf(user) };
    if (!omitEnvTemplate) body.envTemplate = `RELAY_ARTIFACT_URL=${expectedOrigin(headers)}\nRELAY_ARTIFACT_TOKEN=${token}\n`;
    return json(200, body, { pragma: "no-cache" });
  }

  return {
    handle,
    requests,
    setMode(next) {
      mode = next === "disabled" ? "disabled" : "enabled";
    },
    // 让接下来 times 次 kind（"my-token" | "rotate"）请求返回指定状态码；body 省略时返回标准 JSON 错误体。
    failNext(kind, status, { times = 1, body } = {}) {
      statusOverrides.set(kind, { status, times, body });
    },
    clearFailures() {
      statusOverrides.clear();
    },
    setOmitEnvTemplate(v) {
      omitEnvTemplate = Boolean(v);
    },
    // 模拟 share-to-relay 以 Bearer 令牌发布：仅当前有效令牌通过，并刷新最近使用时间。
    useToken(token) {
      const hash = sha256(token);
      for (const [userId, rec] of tokens) {
        if (rec.hash === hash) {
          rec.lastUsedAt = new Date().toISOString();
          return ownerOf(usersById.get(userId));
        }
      }
      return null;
    },
    storedRecords() {
      return Object.fromEntries([...tokens].map(([id, rec]) => [id, { ...rec }]));
    },
    reset() {
      tokens.clear();
      requests.length = 0;
      statusOverrides.clear();
      mode = "enabled";
      omitEnvTemplate = false;
    },
  };
}

// 浏览器测试里模拟生产 Caddy 的同源反代：把 /api/artifact-host/* 交给 mock，浏览器真实携带的标头原样转交。
// 夹具开启了 ENABLE_ARTIFACT_HOST，任何打开设置页的用例都应挂上它，否则门户直连会回 404。
export async function routeArtifactHostThroughMock(context, mock) {
  await context.route("**/api/artifact-host/**", async (route) => {
    const req = route.request();
    const out = mock.handle({ method: req.method(), path: new URL(req.url()).pathname, headers: await req.allHeaders() });
    await route.fulfill({ status: out.status, headers: out.headers, body: out.body });
  });
}

export async function startMockArtifactHostServer(opts = {}) {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const mock = createMockArtifactHost({ ...opts, publicOrigin: opts.publicOrigin || url });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const out = mock.handle({ method: req.method, path: req.url, headers: req.headers });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return Object.assign(mock, {
    url,
    close: () => {
      const p = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      return p;
    },
  });
}

export function signTestJwt(user) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64u(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      isAdmin: Boolean(user.isAdmin),
      iat: now,
      exp: now + 3600,
    })
  );
  const sig = crypto
    .createHmac("sha256", JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

export async function startFixtureServer(opts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "family-hub-ci-"));
  const pingvinDbPath = path.join(tmpDir, "pingvin-share.db");
  const hubDbPath = path.join(tmpDir, "family-hub.db");
  const nowMs = Date.now();
  const uploadsDir = path.join(tmpDir, "uploads");
  const artifactsDir = path.join(tmpDir, "artifacts");
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(path.join(artifactsDir, "sites", "sanya-guide", "files"), { recursive: true });
  fs.mkdirSync(path.join(artifactsDir, "sites", "private-note", "files"), { recursive: true });

  fs.writeFileSync(
    path.join(artifactsDir, "sites", "sanya-guide", "meta.json"),
    JSON.stringify({
      slug: "sanya-guide",
      kind: "html",
      title: "三亚旅行手册",
      description: "家庭共享网页测试",
      access: "family",
      owner: "",
      entrypoint: "index.html",
      raw: false,
      fileCount: 1,
      totalBytes: 2048,
      revision: 1,
      createdAt: new Date(nowMs - 500).toISOString(),
      updatedAt: new Date(nowMs - 500).toISOString(),
    })
  );
  fs.writeFileSync(
    path.join(artifactsDir, "sites", "private-note", "meta.json"),
    JSON.stringify({
      slug: "private-note",
      kind: "markdown",
      title: "私人备忘",
      description: "仅管理员可见",
      access: "private",
      owner: "",
      entrypoint: "index.html",
      raw: false,
      fileCount: 1,
      totalBytes: 512,
      revision: 1,
      createdAt: new Date(nowMs - 1500).toISOString(),
      updatedAt: new Date(nowMs - 1500).toISOString(),
    })
  );

  // Build realistic Pingvin Share SQLite fixture
  const pdb = new DatabaseSync(pingvinDbPath);
  pdb.exec(`
    CREATE TABLE Config (
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT,
      defaultValue TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE User (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      email TEXT NOT NULL,
      isAdmin INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE Share (
      id TEXT PRIMARY KEY,
      createdAt INTEGER NOT NULL,
      name TEXT,
      description TEXT,
      creatorId TEXT NOT NULL,
      expiration INTEGER NOT NULL,
      uploadLocked INTEGER NOT NULL DEFAULT 1,
      isZipReady INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE ShareSecurity (
      shareId TEXT PRIMARY KEY,
      password TEXT,
      maxViews INTEGER
    );
    CREATE TABLE File (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      size TEXT NOT NULL,
      shareId TEXT NOT NULL
    );
  `);

  const insertCfg = pdb.prepare(
    "INSERT INTO Config (category, name, value, defaultValue) VALUES (?, ?, ?, ?)"
  );
  for (const row of [
    ["internal", "jwtSecret", JWT_SECRET, JWT_SECRET],
    ["general", "appName", "Family File Relay", "Pingvin Share"],
    ["general", "appUrl", "https://hub.example.test", "http://localhost:3000"],
    ["share", "chunkSize", "20000000", "10000000"],
    ["share", "maxSize", "10737418240", "1000000000"],
    ["oauth", "google-enabled", "true", "false"],
    ["oauth", "microsoft-enabled", "true", "false"],
    ["oauth", "disablePassword", "true", "false"],
  ]) {
    insertCfg.run(...row);
  }

  const owner = { id: "11111111-1111-4111-8111-111111111111", username: "owner", email: "owner@example.com", isAdmin: 1 };
  const familyUser = { id: "22222222-2222-4222-8222-222222222222", username: "family", email: "member@example.com", isAdmin: 0 };
  const restrictedUser = { id: "user-restricted-3", username: "guest", email: "restricted@example.com", isAdmin: 0 };
  const reusedEmailUser = { id: "user-reused-4", username: "newmember", email: "reused@example.com", isAdmin: 0 };
  const legacyUnboundUser = { id: "user-legacy-5", username: "legacy", email: "legacy@example.com", isAdmin: 0 };

  // Seed a cached avatar file for owner so avatarUrl is tested end-to-end
  const avatarDir = path.join(tmpDir, "avatars");
  fs.mkdirSync(avatarDir, { recursive: true });
  fs.writeFileSync(path.join(avatarDir, `${owner.id}.img`), Buffer.from("fake-jpeg-bytes"));
  fs.writeFileSync(path.join(avatarDir, `${owner.id}.json`), JSON.stringify({ etag: "ciavatar01", contentType: "image/jpeg" }));

  const insUser = pdb.prepare("INSERT INTO User (id, username, email, isAdmin) VALUES (?, ?, ?, ?)");
  insUser.run(owner.id, owner.username, owner.email, owner.isAdmin);
  insUser.run(familyUser.id, familyUser.username, familyUser.email, familyUser.isAdmin);
  insUser.run(restrictedUser.id, restrictedUser.username, restrictedUser.email, restrictedUser.isAdmin);
  insUser.run(reusedEmailUser.id, reusedEmailUser.username, reusedEmailUser.email, reusedEmailUser.isAdmin);
  insUser.run(legacyUnboundUser.id, legacyUnboundUser.username, legacyUnboundUser.email, legacyUnboundUser.isAdmin);

  const apkDir = path.join(uploadsDir, "family-hub-android");
  fs.mkdirSync(apkDir, { recursive: true });
  const apkFixtureBytes = Buffer.concat([
    Buffer.from("PK\x03\x04family-hub-ci-fixture-apk-v2.1.0-payload"),
    Buffer.alloc(65536, 0x41),
  ]);
  fs.writeFileSync(path.join(apkDir, "file-apk-1"), apkFixtureBytes);
  const apkSha256 = crypto.createHash("sha256").update(apkFixtureBytes).digest("hex");
  const apkVersionCode = 4;

  const insShare = pdb.prepare(
    // Seeded shares were completed long ago, so Pingvin has already built their ZIPs.
    "INSERT INTO Share (id, createdAt, name, description, creatorId, expiration, uploadLocked, isZipReady, views) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)"
  );
  insShare.run(
    "family-hub-android",
    nowMs,
    "Family Hub 安卓 App v2.1.0",
    `CI 测试版安装包 (versionCode=${apkVersionCode}, sha256=${apkSha256})`,
    owner.id,
    0,
    5
  );
  insShare.run("sample-pack", nowMs - 1000, "示例宠物包", "桌面宠物包", owner.id, 0, 12);
  insShare.run("owner-private-doc", nowMs - 2000, "私人文件", "仅本人可见", owner.id, 0, 1);
  insShare.run("owner-sheet-note", nowMs - 2500, "家庭预算表", "私有表格预览测试", owner.id, 0, 0);
  insShare.run("preview-pack", nowMs - 500, "预览测试包", "含视频/PDF/MD/CSV/Excel", owner.id, 0, 3);

  const insFile = pdb.prepare("INSERT INTO File (id, name, size, shareId) VALUES (?, ?, ?, ?)");
  insFile.run("file-apk-1", "FamilyHub-v2.1.0.apk", String(apkFixtureBytes.length), "family-hub-android");
  insFile.run("file-pet-1", "pet.json", "570", "sample-pack");
  insFile.run("file-doc-1", "secret.pdf", "4096", "owner-private-doc");

  // Minimal valid 1-page PDF for pdf.js rendering
  const minPdf = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] >> endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n`;

  // Seed real disk fixture files for preview-pack, owner-private-doc & owner-sheet-note
  const privDir = path.join(uploadsDir, "owner-private-doc");
  fs.mkdirSync(privDir, { recursive: true });
  fs.writeFileSync(path.join(privDir, "file-doc-1"), minPdf, "utf8");

  const sheetDir = path.join(uploadsDir, "owner-sheet-note");
  fs.mkdirSync(sheetDir, { recursive: true });
  const sheetCsv = "项目,预算,状态\n机票,4200,已订\n酒店,3600,比价中\n";
  fs.writeFileSync(path.join(sheetDir, "file-sheet-1"), sheetCsv, "utf8");
  insFile.run("file-sheet-1", "trip-budget.csv", String(Buffer.byteLength(sheetCsv)), "owner-sheet-note");

  const prevDir = path.join(uploadsDir, "preview-pack");
  fs.mkdirSync(prevDir, { recursive: true });

  const mdContent = "# 家庭清单\n\n- **买牛奶**\n- 看 `Immich` 云相册\n\n```js\nconsole.log('hi');\n```\n";
  fs.writeFileSync(path.join(prevDir, "file-md-1"), mdContent, "utf8");
  insFile.run("file-md-1", "notes.md", String(Buffer.byteLength(mdContent)), "preview-pack");

  const csvContent = "姓名,角色,账号\n管理员,管理员,owner-photos@example.com\n家人,成员,member@example.com\n";
  fs.writeFileSync(path.join(prevDir, "file-csv-1"), csvContent, "utf8");
  insFile.run("file-csv-1", "family.csv", String(Buffer.byteLength(csvContent)), "preview-pack");

  const videoBuf = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
  fs.writeFileSync(path.join(prevDir, "file-mp4-1"), videoBuf);
  insFile.run("file-mp4-1", "clip.mp4", String(videoBuf.length), "preview-pack");

  // Real valid 2-sheet XLSX workbook
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["项目", "费用"], ["VM", "$50"], ["HDD", "$20"]]), "月度账单");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["设备", "状态"], ["Android", "已备份"]]), "设备清单");
  const xlsxPath = path.join(prevDir, "file-xlsx-1");
  XLSX.writeFile(wb, xlsxPath, { bookType: "xlsx" });
  insFile.run("file-xlsx-1", "budget.xlsx", String(fs.statSync(xlsxPath).size), "preview-pack");
  if (opts.legacyWorkbook) {
    const legacy = XLSX.utils.book_new();
    const rows = Array.from({ length: 302 }, (_, i) => Array.from({ length: 41 }, (_, j) => i * 100 + j));
    XLSX.utils.book_append_sheet(legacy, XLSX.utils.aoa_to_sheet(rows), "历史账单");
    const bytes = XLSX.write(legacy, { type: "buffer", bookType: "xls" });
    const legacyDir = path.join(uploadsDir, "legacy-sheet");
    fs.mkdirSync(legacyDir);
    fs.writeFileSync(path.join(legacyDir, "file-xls-1"), bytes);
    insShare.run("legacy-sheet", nowMs - 3000, "历史账单", "私有旧版表格", owner.id, 0, 0);
    insFile.run("file-xls-1", "legacy.xls", String(bytes.length), "legacy-sheet");
  }

  fs.writeFileSync(path.join(prevDir, "file-pdf-1"), minPdf, "utf8");
  insFile.run("file-pdf-1", "guide.pdf", String(Buffer.byteLength(minPdf)), "preview-pack");
  pdb.close();

  // Pre-seed hubDb with generation-bound visibility + immich backup keys (bound by immutable pingvin_user_id)
  const hdb = new DatabaseSync(hubDbPath);
  hdb.exec(`
    CREATE TABLE share_visibility (
      share_id TEXT PRIMARY KEY,
      visibility TEXT NOT NULL DEFAULT 'private',
      category TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_by TEXT,
      share_created_at TEXT,
      share_creator_id TEXT,
      share_attempt_id TEXT
    );
    CREATE TABLE immich_backup_keys (
      login_email TEXT PRIMARY KEY,
      pingvin_user_id TEXT UNIQUE,
      immich_user_id TEXT NOT NULL,
      immich_email TEXT NOT NULL,
      api_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  hdb
    .prepare("INSERT INTO share_visibility VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("family-hub-android", "family", "software", 1, nowMs, owner.id, String(nowMs), owner.id, "");
  hdb
    .prepare("INSERT INTO share_visibility VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("sample-pack", "family", "pet", 0, nowMs, owner.id, String(nowMs - 1000), owner.id, "");
  hdb
    .prepare("INSERT INTO share_visibility VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("owner-private-doc", "private", "doc", 0, nowMs, owner.id, String(nowMs - 2000), owner.id, "");
  hdb
    .prepare("INSERT INTO share_visibility VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("owner-sheet-note", "private", "doc", 0, nowMs, owner.id, String(nowMs - 2500), owner.id, "");
  hdb
    .prepare("INSERT INTO share_visibility VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("preview-pack", "family", "doc", 0, nowMs, owner.id, String(nowMs - 500), owner.id, "");
  const mockImmich = await startMockImmichServer();

  // Real local Pingvin HTTP upstream backed by pingvin-share.db + patches/pingvin/uploadAttempt.js
  const pingvinCreateCalls = [];
  const pingvinDeleteCalls = [];
  const pingvinUploadedFiles = [];
  let pingvinCreateHook = null;
  let pingvinDeleteHook = null;
  let pingvinDeleteFilesHook = null;
  let pingvinReclaimPhaseHook = null;
  // Pingvin builds archive.zip after /complete returns; tests can stretch (ms) or stall (null) that window.
  let pingvinZipDelayMs = 0;
  const mockPingvinServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const urlObj = new URL(req.url, "http://127.0.0.1");
      const pathname = urlObj.pathname;
      const cookieHeader = String(req.headers.cookie || "");
      const tokenMatch = cookieHeader.match(/(?:^|;\s*)access_token=([^;]+)/);
      let user = null;
      if (tokenMatch) {
        try {
          const payload = jwt.verify(decodeURIComponent(tokenMatch[1]), JWT_SECRET);
          const pdb = new DatabaseSync(pingvinDbPath, { readOnly: true });
          try {
            user = pdb.prepare("SELECT id, username, email, isAdmin FROM User WHERE id = ?").get(payload.sub) || null;
          } finally {
            pdb.close();
          }
        } catch {}
      }

      if (req.method === "POST" && pathname === "/api/shares") {
        if (!user) {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ statusCode: 401, message: "Unauthorized" }));
        }
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        const shareId = String(body.id || "").trim();
        const attemptId = String(req.headers["x-upload-attempt-id"] || "").trim();
        pingvinCreateCalls.push({ shareId, userId: user.id, attemptId });

        if (typeof pingvinCreateHook === "function") {
          const hookRes = await pingvinCreateHook({ phase: "before_persist", shareId, userId: user.id, attemptId, body, req, res });
          if (hookRes === "handled") return;
        }

        const pdb = new DatabaseSync(pingvinDbPath);
        try {
          return await pingvinUploadAttempt.withShareOpLock(shareId, async () => {
            pdb.exec("PRAGMA busy_timeout = 5000;");
            const existing = pdb.prepare("SELECT id FROM Share WHERE id = ?").get(shareId);
            if (existing) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ statusCode: 400, message: "Share id already in use" }));
            }
            const createdAt = Date.now();
            pdb
              .prepare(
                "INSERT INTO Share (id, createdAt, name, description, creatorId, expiration, uploadLocked, isZipReady) VALUES (?, ?, ?, ?, ?, 0, 0, 0)"
              )
              .run(shareId, createdAt, body.name || null, body.description || "", user.id);
            // Mirrors patches/pingvin/apply.py ShareService reclaim patch!
            try {
              pingvinUploadAttempt.prepareShareDirOnCreate(uploadsDir, shareId);
            } catch (dirErr) {
              try {
                pdb
                  .prepare("DELETE FROM Share WHERE id = ? AND createdAt = ? AND creatorId = ?")
                  .run(shareId, createdAt, user.id);
              } catch {}
              res.writeHead(409, { "Content-Type": "application/json" });
              return res.end(
                JSON.stringify({
                  statusCode: 409,
                  message: `Share directory quarantine failed: ${dirErr && dirErr.message ? dirErr.message : "unknown_error"}`,
                })
              );
            }
            pingvinUploadAttempt.prepareShareAttemptOnCreate(
              uploadsDir,
              { id: shareId, creatorId: user.id, createdAt },
              attemptId
            );
            if (typeof pingvinCreateHook === "function") {
              const afterRes = await pingvinCreateHook({ phase: "after_persist", shareId, userId: user.id, attemptId, createdAt, req, res });
              if (afterRes === "handled") return;
            }
            res.writeHead(201, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ id: shareId, createdAt, name: body.name || null }));
          });
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ statusCode: 400, message: err.message || "Share id already in use" }));
        } finally {
          pdb.close();
        }
      }

      const delMatch = req.method === "DELETE" ? pathname.match(/^\/api\/shares\/([^/]+)$/) : null;
      if (delMatch) {
        if (!user) {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ statusCode: 401, message: "Unauthorized" }));
        }
        const shareId = decodeURIComponent(delMatch[1]);
        pingvinDeleteCalls.push({ shareId, userId: user.id, headers: { ...req.headers } });
        if (typeof pingvinDeleteHook === "function") {
          const hookRes = await pingvinDeleteHook({ shareId, userId: user.id, req, res });
          if (hookRes === "handled") return;
        }
        const reclaimOptions = pingvinUploadAttempt.parseReclaimOptions(req.headers, user);
        const pdb = new DatabaseSync(pingvinDbPath);
        try {
          return await pingvinUploadAttempt.withShareOpLock(shareId, async () => {
            pdb.exec("PRAGMA busy_timeout = 5000;");
            const runDeleteAllFiles = async (targetRelId) => {
              if (typeof pingvinDeleteFilesHook === "function") {
                await pingvinDeleteFilesHook({ shareId, targetRelId, userId: user.id, req });
              }
              fs.rmSync(path.join(uploadsDir, targetRelId), { recursive: true, force: true });
            };
            if (reclaimOptions && reclaimOptions.isReclaim) {
              const reclaimOkBody = (reclaimStatus) =>
                JSON.stringify({
                  ok: true,
                  reclaimStatus,
                  shareId,
                  attemptId: reclaimOptions.attemptId,
                  createdAt: reclaimOptions.createdAt,
                });
              if (!reclaimOptions.valid) {
                res.writeHead(409, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 409, error: "invalid_reclaim_identity", message: "Invalid reclaim identity" }));
              }
              const journalCheck = pingvinUploadAttempt.inspectReclaimJournal(uploadsDir, shareId, reclaimOptions);
              if (journalCheck.status === "read_error") {
                res.writeHead(500, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 500, error: journalCheck.reason, message: `Share reclaim journal read failed: ${journalCheck.reason}` }));
              }
              if (journalCheck.status === "corrupt") {
                res.writeHead(409, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 409, error: journalCheck.reason, message: `Share reclaim identity mismatch: ${journalCheck.reason}` }));
              }
              if (journalCheck.status === "found") {
                const existingJournal = journalCheck.journal;
                if (existingJournal.stage === "pending_delete") {
                  const liveRow = pdb.prepare("SELECT id, creatorId, createdAt FROM Share WHERE id = ?").get(shareId);
                  if (liveRow) {
                    const verifiedPending = pingvinUploadAttempt.verifyShareReclaimMatch(uploadsDir, liveRow, reclaimOptions);
                    if (verifiedPending.isReadError) {
                      res.writeHead(500, { "Content-Type": "application/json" });
                      return res.end(JSON.stringify({ statusCode: 500, error: verifiedPending.reason, message: `Share reclaim marker read failed: ${verifiedPending.reason}` }));
                    }
                    if (verifiedPending.ok) {
                      const delPending = pdb
                        .prepare("DELETE FROM Share WHERE id = ? AND createdAt = ? AND creatorId = ?")
                        .run(shareId, liveRow.createdAt, liveRow.creatorId);
                      if (!delPending || Number(delPending.changes) !== 1) {
                        res.writeHead(409, { "Content-Type": "application/json" });
                        return res.end(JSON.stringify({ statusCode: 409, error: "concurrent_replace", message: "Share reclaim identity mismatch" }));
                      }
                      try {
                        if (typeof pingvinReclaimPhaseHook === "function") {
                          await pingvinReclaimPhaseHook({ phase: "after_delete_many_before_db_deleted_journal", shareId, stage: existingJournal });
                        }
                        const dbDelStage = pingvinUploadAttempt.markReclaimDbDeleted(uploadsDir, existingJournal);
                        if (typeof pingvinReclaimPhaseHook === "function") {
                          await pingvinReclaimPhaseHook({ phase: "after_db_deleted_journal_before_rename", shareId, stage: dbDelStage });
                        }
                        const qRes = pingvinUploadAttempt.quarantineReclaimShareDir(uploadsDir, dbDelStage, reclaimOptions, false);
                        if (!qRes.ok) {
                          res.writeHead(409, { "Content-Type": "application/json" });
                          return res.end(JSON.stringify({ statusCode: 409, error: qRes.reason, message: `Share reclaim identity mismatch: ${qRes.reason}` }));
                        }
                        await runDeleteAllFiles(qRes.stage.quarantineRelId);
                        pingvinUploadAttempt.finishReclaimCleanup(uploadsDir, qRes.stage);
                      } catch (err) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                      }
                      res.writeHead(200, { "Content-Type": "application/json" });
                      return res.end(reclaimOkBody("reclaimed"));
                    }
                    let resumedOther;
                    try {
                      resumedOther = pingvinUploadAttempt.resumeReclaimQuarantine(uploadsDir, existingJournal, reclaimOptions, true);
                    } catch (err) {
                      res.writeHead(500, { "Content-Type": "application/json" });
                      return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                    }
                    if (!resumedOther.ok) {
                      res.writeHead(409, { "Content-Type": "application/json" });
                      return res.end(JSON.stringify({ statusCode: 409, error: resumedOther.reason, message: `Share reclaim identity mismatch: ${resumedOther.reason}` }));
                    }
                    try {
                      await runDeleteAllFiles(resumedOther.stage.quarantineRelId);
                      pingvinUploadAttempt.finishReclaimCleanup(uploadsDir, resumedOther.stage);
                    } catch (err) {
                      res.writeHead(500, { "Content-Type": "application/json" });
                      return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                    }
                    res.writeHead(200, { "Content-Type": "application/json" });
                    return res.end(reclaimOkBody("reclaimed"));
                  }
                  let resumedPending;
                  try {
                    resumedPending = pingvinUploadAttempt.resumeReclaimQuarantine(uploadsDir, existingJournal, reclaimOptions, false);
                  } catch (err) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                  }
                  if (!resumedPending.ok) {
                    res.writeHead(409, { "Content-Type": "application/json" });
                    return res.end(JSON.stringify({ statusCode: 409, error: resumedPending.reason, message: `Share reclaim identity mismatch: ${resumedPending.reason}` }));
                  }
                  try {
                    await runDeleteAllFiles(resumedPending.stage.quarantineRelId);
                    pingvinUploadAttempt.finishReclaimCleanup(uploadsDir, resumedPending.stage);
                  } catch (err) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                  }
                  res.writeHead(200, { "Content-Type": "application/json" });
                  return res.end(reclaimOkBody("reclaimed"));
                }
                const liveRow = existingJournal.stage === "db_deleted"
                  ? pdb.prepare("SELECT id FROM Share WHERE id = ?").get(shareId)
                  : null;
                let resumed;
                try {
                  resumed = pingvinUploadAttempt.resumeReclaimQuarantine(uploadsDir, existingJournal, reclaimOptions, Boolean(liveRow));
                } catch (err) {
                  res.writeHead(500, { "Content-Type": "application/json" });
                  return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                }
                if (!resumed.ok) {
                  res.writeHead(409, { "Content-Type": "application/json" });
                  return res.end(JSON.stringify({ statusCode: 409, error: resumed.reason, message: `Share reclaim identity mismatch: ${resumed.reason}` }));
                }
                try {
                  await runDeleteAllFiles(resumed.stage.quarantineRelId);
                  pingvinUploadAttempt.finishReclaimCleanup(uploadsDir, resumed.stage);
                } catch (err) {
                  res.writeHead(500, { "Content-Type": "application/json" });
                  return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                return res.end(reclaimOkBody("reclaimed"));
              }
              const row = pdb.prepare("SELECT id, creatorId, createdAt FROM Share WHERE id = ?").get(shareId);
              if (!row) {
                const dirCheck = pingvinUploadAttempt.inspectShareAttemptDir(uploadsDir, shareId, reclaimOptions);
                if (dirCheck.status === "read_error") {
                  res.writeHead(500, { "Content-Type": "application/json" });
                  return res.end(JSON.stringify({ statusCode: 500, error: dirCheck.reason, message: `Share directory inspection failed: ${dirCheck.reason}` }));
                }
                if (dirCheck.status === "matched") {
                  try {
                    const orphanStage = pingvinUploadAttempt.beginReclaimCleanup(uploadsDir, dirCheck.marker, reclaimOptions);
                    await runDeleteAllFiles(orphanStage.quarantineRelId);
                    pingvinUploadAttempt.finishReclaimCleanup(uploadsDir, orphanStage);
                  } catch (err) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
                  }
                  res.writeHead(200, { "Content-Type": "application/json" });
                  return res.end(reclaimOkBody("reclaimed"));
                }
                if (dirCheck.status === "absent") {
                  res.writeHead(200, { "Content-Type": "application/json" });
                  return res.end(reclaimOkBody("confirmed_absent"));
                }
                res.writeHead(409, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 409, error: dirCheck.reason, message: `Share reclaim identity mismatch: ${dirCheck.reason}` }));
              }
              if (row.creatorId !== user.id && user.isAdmin !== 1) {
                res.writeHead(403, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 403, message: "Forbidden" }));
              }
              const verified = pingvinUploadAttempt.verifyShareReclaimMatch(uploadsDir, row, reclaimOptions);
              if (verified.isReadError) {
                res.writeHead(500, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 500, error: verified.reason, message: `Share reclaim marker read failed: ${verified.reason}` }));
              }
              if (!verified.ok) {
                res.writeHead(409, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 409, error: verified.reason, message: `Share reclaim identity mismatch: ${verified.reason}` }));
              }
              let intentStage;
              try {
                intentStage = pingvinUploadAttempt.writeReclaimIntent(uploadsDir, row, reclaimOptions);
              } catch (err) {
                res.writeHead(500, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 500, error: "journal_persist_failed", message: err && err.message ? err.message : "Journal persist failed" }));
              }
              const delInfo = pdb
                .prepare("DELETE FROM Share WHERE id = ? AND createdAt = ? AND creatorId = ?")
                .run(shareId, row.createdAt, row.creatorId);
              if (!delInfo || Number(delInfo.changes) !== 1) {
                res.writeHead(409, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 409, error: "concurrent_replace", message: "Share reclaim identity mismatch" }));
              }
              try {
                if (typeof pingvinReclaimPhaseHook === "function") {
                  await pingvinReclaimPhaseHook({ phase: "after_delete_many_before_db_deleted_journal", shareId, stage: intentStage });
                }
                const dbDeletedStage = pingvinUploadAttempt.markReclaimDbDeleted(uploadsDir, intentStage);
                if (typeof pingvinReclaimPhaseHook === "function") {
                  await pingvinReclaimPhaseHook({ phase: "after_db_deleted_journal_before_rename", shareId, stage: dbDeletedStage });
                }
                const qRes = pingvinUploadAttempt.quarantineReclaimShareDir(uploadsDir, dbDeletedStage, reclaimOptions, false);
                if (!qRes.ok) {
                  res.writeHead(409, { "Content-Type": "application/json" });
                  return res.end(JSON.stringify({ statusCode: 409, error: qRes.reason, message: `Share reclaim identity mismatch: ${qRes.reason}` }));
                }
                await runDeleteAllFiles(qRes.stage.quarantineRelId);
                pingvinUploadAttempt.finishReclaimCleanup(uploadsDir, qRes.stage);
              } catch (err) {
                res.writeHead(500, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ statusCode: 500, error: "file_cleanup_failed", message: err && err.message ? err.message : "File cleanup failed" }));
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              return res.end(reclaimOkBody("reclaimed"));
            }
            const row = pdb.prepare("SELECT id, creatorId FROM Share WHERE id = ?").get(shareId);
            if (!row) {
              res.writeHead(404, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ statusCode: 404, message: "Share not found" }));
            }
            if (row.creatorId !== user.id && user.isAdmin !== 1) {
              res.writeHead(403, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ statusCode: 403, message: "Forbidden" }));
            }
            pdb.prepare("DELETE FROM Share WHERE id = ?").run(shareId);
            try {
              fs.rmSync(path.join(uploadsDir, shareId), { recursive: true, force: true });
            } catch {}
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ ok: true }));
          });
        } finally {
          pdb.close();
        }
      }

      // Chunked upload / complete / ZIP — mirrors Pingvin Share 1.13.0 LocalFileService.create,
      // ShareService.complete and ShareService.createZip (archiver uses File.name as the entry name).
      const upMatch = req.method === "POST" ? pathname.match(/^\/api\/shares\/([^/]+)\/files$/) : null;
      if (upMatch) {
        const shareId = decodeURIComponent(upMatch[1]);
        const q = urlObj.searchParams;
        const pdb = new DatabaseSync(pingvinDbPath);
        try {
          pdb.exec("PRAGMA busy_timeout = 5000;");
          const share = pdb.prepare("SELECT id, creatorId, uploadLocked FROM Share WHERE id = ?").get(shareId);
          if (!user || !share || share.creatorId !== user.id) {
            res.writeHead(403, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 403, message: "Forbidden" }));
          }
          if (share.uploadLocked) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 400, message: "Share is already completed" }));
          }
          let fileId = String(q.get("id") || "");
          if (!fileId) fileId = crypto.randomUUID();
          else if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fileId)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 400, message: "Invalid file ID format" }));
          }
          const name = q.get("name");
          const chunkIndex = parseInt(q.get("chunkIndex"), 10);
          const totalChunks = parseInt(q.get("totalChunks"), 10);
          const shareDir = path.join(uploadsDir, shareId);
          fs.mkdirSync(shareDir, { recursive: true });
          const tmpPath = path.join(shareDir, `${fileId}.tmp-chunk`);
          const chunkSizeCfg = Number(pdb.prepare("SELECT value FROM Config WHERE category = 'share' AND name = 'chunkSize'").get()?.value || 20000000);
          const diskSize = fs.existsSync(tmpPath) ? fs.statSync(tmpPath).size : 0;
          if (Math.ceil(diskSize / chunkSizeCfg) !== chunkIndex) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 400, message: "Unexpected chunk received", error: "unexpected_chunk_index" }));
          }
          fs.appendFileSync(tmpPath, Buffer.concat(chunks));
          if (chunkIndex === totalChunks - 1) {
            const finalPath = path.join(shareDir, fileId);
            fs.renameSync(tmpPath, finalPath);
            pdb
              .prepare("INSERT INTO File (id, name, size, shareId) VALUES (?, ?, ?, ?)")
              .run(fileId, name, String(fs.statSync(finalPath).size), shareId);
            pingvinUploadedFiles.push({ shareId, fileId, name });
          }
          res.writeHead(201, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ id: fileId, name }));
        } finally {
          pdb.close();
        }
      }

      const completeMatch = req.method === "POST" ? pathname.match(/^\/api\/shares\/([^/]+)\/complete$/) : null;
      if (completeMatch) {
        const shareId = decodeURIComponent(completeMatch[1]);
        const pdb = new DatabaseSync(pingvinDbPath);
        try {
          pdb.exec("PRAGMA busy_timeout = 5000;");
          const share = pdb.prepare("SELECT id, creatorId, uploadLocked FROM Share WHERE id = ?").get(shareId);
          if (!user || !share || share.creatorId !== user.id) {
            res.writeHead(403, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 403, message: "Forbidden" }));
          }
          if (share.uploadLocked) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 400, message: "Share already completed" }));
          }
          const files = pdb.prepare("SELECT id, name FROM File WHERE shareId = ?").all(shareId);
          if (files.length === 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ statusCode: 400, message: "You need at least on file in your share to complete it." }));
          }
          pdb.prepare("UPDATE Share SET uploadLocked = 1 WHERE id = ?").run(shareId);
          if (files.length > 1) {
            const shareDir = path.join(uploadsDir, shareId);
            const buildZip = () => {
              const zip = buildZipArchive(
                files.map((f) => ({ name: f.name, data: fs.readFileSync(path.join(shareDir, f.id)) }))
              );
              fs.writeFileSync(path.join(shareDir, "archive.zip"), zip);
              const wdb = new DatabaseSync(pingvinDbPath);
              try {
                wdb.exec("PRAGMA busy_timeout = 5000;");
                wdb.prepare("UPDATE Share SET isZipReady = 1 WHERE id = ?").run(shareId);
              } finally {
                wdb.close();
              }
            };
            if (pingvinZipDelayMs === 0) buildZip();
            else if (pingvinZipDelayMs !== null) setTimeout(buildZip, pingvinZipDelayMs);
          }
          res.writeHead(202, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ id: shareId }));
        } finally {
          pdb.close();
        }
      }

      const zipMatch = req.method === "GET" ? pathname.match(/^\/api\/shares\/([^/]+)\/files\/zip$/) : null;
      if (zipMatch) {
        const shareId = decodeURIComponent(zipMatch[1]);
        const zipPath = path.join(uploadsDir, shareId, "archive.zip");
        if (!fs.existsSync(zipPath)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ statusCode: 404, message: "Zip not ready" }));
        }
        const buf = fs.readFileSync(zipPath);
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${shareId}.zip"`,
          "Content-Length": String(buf.length),
        });
        return res.end(buf);
      }

      const rawPath = String(req.url || "/").split("?")[0];
      const fileDlMatch = req.method === "GET" ? rawPath.match(/^\/+api\/+shares\/([^/]+)\/files\/([^/]+)$/i) : null;
      if (fileDlMatch) {
        const shareId = decodeURIComponent(fileDlMatch[1]);
        const fileId = decodeURIComponent(fileDlMatch[2]);
        const pdb = new DatabaseSync(pingvinDbPath, { readOnly: true });
        let fileRow = null;
        try {
          fileRow = pdb.prepare("SELECT id, name, shareId FROM File WHERE shareId = ? AND (id = ? OR name = ?)").get(shareId, fileId, fileId) || null;
        } finally {
          pdb.close();
        }
        if (!fileRow) {
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ statusCode: 404, message: "File not found" }));
        }
        const diskPath = path.join(uploadsDir, shareId, fileRow.id);
        const body = fs.existsSync(diskPath) ? fs.readFileSync(diskPath) : Buffer.from("mock-file-bytes");
        const ct = String(fileRow.name || "").endsWith(".apk")
          ? "application/vnd.android.package-archive"
          : "application/octet-stream";
        // Intentionally omit Cache-Control: no-store so Caddyfile header_down MUST enforce it!
        const dlHeaders = { "Content-Type": ct, "Content-Length": String(body.length) };
        if (urlObj.searchParams.get("download") === "true") {
          const leaf = path.posix.basename(String(fileRow.name || "download"));
          dlHeaders["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(leaf)}`;
        }
        res.writeHead(200, dlHeaders);
        return res.end(body);
      }

      if (req.method === "POST" && /^\/+api\/+auth\/+token$/i.test(rawPath)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ accessToken: "mock-refreshed-token" }));
      }
      if (req.method === "POST" && /^\/+api\/+auth\/+signout$/i.test(rawPath)) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "access_token=; Path=/; Max-Age=0; HttpOnly",
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ statusCode: 404, message: "Not found" }));
    });
  });
  const mockPingvinPort = await getFreePort();
  await new Promise((resolve) => mockPingvinServer.listen(mockPingvinPort, "127.0.0.1", resolve));
  const mockPingvin = {
    url: `http://127.0.0.1:${mockPingvinPort}`,
    createCalls: pingvinCreateCalls,
    deleteCalls: pingvinDeleteCalls,
    uploadedFiles: pingvinUploadedFiles,
    setZipDelay(ms) {
      pingvinZipDelayMs = ms === null ? null : Math.max(0, Number(ms) || 0);
    },
    setCreateHook(fn) {
      pingvinCreateHook = fn || null;
    },
    setDeleteHook(fn) {
      pingvinDeleteHook = fn || null;
    },
    setDeleteFilesHook(fn) {
      pingvinDeleteFilesHook = fn || null;
    },
    setReclaimPhaseHook(fn) {
      pingvinReclaimPhaseHook = fn || null;
    },
    close() {
      const p = new Promise((resolve) => mockPingvinServer.close(resolve));
      mockPingvinServer.closeAllConnections?.();
      return p;
    },
  };

  // Ephemeral loopback HTTPS mock Web Push server (trusted via NODE_EXTRA_CA_CERTS for real encrypted push delivery tests)
  let mockWebPush = null;
  let extraCaCertPath = "";
  try {
    const keyPath = path.join(tmpDir, "webpush-test.key");
    const certPath = path.join(tmpDir, "webpush-test.crt");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "pipe" }
    );
    const received = [];
    const statusOverrides = new Map();
    const requestHooks = new Map();
    const wpServer = https.createServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      (req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
          const body = Buffer.concat(chunks);
          received.push({
            method: req.method,
            url: req.url,
            headers: { ...req.headers },
            bodyLength: body.length,
          });
          const hook = requestHooks.get(req.url);
          if (hook) {
            try {
              await hook(req);
            } catch {}
          }
          const code = statusOverrides.get(req.url) || 201;
          res.writeHead(code, { "Content-Type": "text/plain" });
          res.end(code === 201 ? "Created" : "Error");
        });
      }
    );
    const wpPort = await getFreePort();
    await new Promise((resolve) => wpServer.listen(wpPort, "127.0.0.1", resolve));
    extraCaCertPath = certPath;
    mockWebPush = {
      baseUrl: `https://127.0.0.1:${wpPort}`,
      endpoint(subPath) {
        return `https://127.0.0.1:${wpPort}${subPath}`;
      },
      received,
      setStatus(subPath, statusCode) {
        if (statusCode == null) statusOverrides.delete(subPath);
        else statusOverrides.set(subPath, statusCode);
      },
      setHook(subPath, fn) {
        if (fn == null) requestHooks.delete(subPath);
        else requestHooks.set(subPath, fn);
      },
      close() {
        const p = new Promise((resolve) => wpServer.close(resolve));
        wpServer.closeAllConnections?.();
        return p;
      },
    };
  } catch {
    mockWebPush = null;
  }

  const insKey = hdb.prepare(
    "INSERT INTO immich_backup_keys (login_email, pingvin_user_id, immich_user_id, immich_email, api_key, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  insKey.run(owner.email, owner.id, "immich-u-1", "owner-photos@example.com", mockImmich.ownerKey, nowMs);
  insKey.run(restrictedUser.email, restrictedUser.id, "immich-u-2", "restricted@example.com", mockImmich.restrictedKey, nowMs);
  // Key bound to a previously deleted Pingvin user whose email was later reassigned to reusedEmailUser
  insKey.run(reusedEmailUser.email, "user-deleted-0", "immich-u-deleted", "old@example.com", mockImmich.reusedOldKey, nowMs);
  // Legacy unmigrated row with NULL pingvin_user_id (must stay disabled until explicitly verified)
  insKey.run(legacyUnboundUser.email, null, "immich-u-legacy", "legacy@example.com", mockImmich.legacyKey, nowMs);
  hdb.close();

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverPath = path.join(REPO_ROOT, "family-hub", "server.js");

  const launch = () => spawn(process.execPath, [serverPath], {
    cwd: path.join(REPO_ROOT, "family-hub"),
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^VISION_/i.test(name))),
      PORT: String(port),
      PINGVIN_DB_PATH: pingvinDbPath,
      PINGVIN_UPLOADS_DIR: uploadsDir,
      PINGVIN_INTERNAL_URL: mockPingvin.url,
      HUB_DB_PATH: hubDbPath,
      ALBUM_META_PATH: path.join(tmpDir, "album-meta.json"),
      ARTIFACTS_DIR: artifactsDir,
      APP_URL: baseUrl,
      ENABLE_IMMICH: "true",
      ENABLE_ARTIFACT_HOST: "true",
      ANDROID_APP_SHARE_ID: "family-hub-android",
      SEED_PINNED_SHARE_ID: "sample-pack",
      PHOTOS_PUBLIC_URL: "https://photos.example.test",
      IMMICH_INTERNAL_URL: mockImmich.url,
      ...(extraCaCertPath ? { NODE_EXTRA_CA_CERTS: extraCaCertPath } : {}),
      ...(opts.env || {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let proc;
  async function startHub() {
    proc = launch();
    let logs = "";
    proc.stdout.on("data", (d) => (logs += d.toString()));
    proc.stderr.on("data", (d) => (logs += d.toString()));
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`family-hub exited prematurely (${proc.exitCode}):\n${logs}`);
      try {
        const r = await fetch(`${baseUrl}/api/family/health`);
        if (r.ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    proc.kill();
    throw new Error(`family-hub did not become healthy in time:\n${logs}`);
  }
  await startHub();

  return {
    async restartHub() {
      // 模拟部署：仅替换本地 Hub 子进程，沿用相同数据卷、账号和模拟上游。
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fixture stop timeout')), 5000);
        proc.once('close', () => { clearTimeout(timer); resolve(); });
        proc.kill();
      });
      await startHub();
    },
    baseUrl,
    pingvinDbPath,
    hubDbPath,
    uploadsDir,
    apkSha256,
    apkVersionCode,
    owner,
    familyUser,
    restrictedUser,
    reusedEmailUser,
    legacyUnboundUser,
    mockImmich,
    mockPingvin,
    mockWebPush,
    // 同源 /api/artifact-host/* 的模拟上游（浏览器测试经 Playwright route 转发，等价于 Caddy 反代）
    mockArtifactHost: createMockArtifactHost({
      users: [owner, familyUser, restrictedUser, reusedEmailUser, legacyUnboundUser],
      publicOrigin: baseUrl,
    }),
    ownerCookie: `access_token=${signTestJwt(owner)}`,
    familyCookie: `access_token=${signTestJwt(familyUser)}`,
    restrictedCookie: `access_token=${signTestJwt(restrictedUser)}`,
    reusedEmailCookie: `access_token=${signTestJwt(reusedEmailUser)}`,
    legacyUnboundCookie: `access_token=${signTestJwt(legacyUnboundUser)}`,
    async stop() {
      const exited = new Promise((resolve) => {
        if (proc.exitCode !== null || proc.killed) return resolve();
        proc.once("close", resolve);
        setTimeout(resolve, 2000);
      });
      try { proc.kill("SIGTERM"); } catch {}
      await mockImmich.close();
      await mockPingvin.close();
      if (mockWebPush) await mockWebPush.close();
      await exited;
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      } catch {}
    },
  };
}

export async function createPreChangeSchemaFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "family-hub-prechange-"));
  const pingvinDbPath = path.join(tmpDir, "pingvin-share.db");
  const hubDbPath = path.join(tmpDir, "family-hub.db");
  const uploadsDir = path.join(tmpDir, "uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });

  const pdb = new DatabaseSync(pingvinDbPath);
  pdb.exec(`
    CREATE TABLE Config (category TEXT NOT NULL, name TEXT NOT NULL, value TEXT, defaultValue TEXT NOT NULL DEFAULT '');
    CREATE TABLE User (id TEXT PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL, isAdmin INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE Share (id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, name TEXT, description TEXT, creatorId TEXT NOT NULL, expiration INTEGER NOT NULL, uploadLocked INTEGER NOT NULL DEFAULT 1, isZipReady INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE ShareSecurity (shareId TEXT PRIMARY KEY, password TEXT, maxViews INTEGER);
    CREATE TABLE File (id TEXT PRIMARY KEY, name TEXT NOT NULL, size TEXT NOT NULL, shareId TEXT NOT NULL);
  `);
  const insertCfg = pdb.prepare("INSERT INTO Config (category, name, value, defaultValue) VALUES (?, ?, ?, ?)");
  for (const row of [
    ["internal", "jwtSecret", JWT_SECRET, JWT_SECRET],
    ["general", "appName", "Family File Relay", "Pingvin Share"],
    ["general", "appUrl", "https://hub.example.test", "http://localhost:3000"],
  ]) {
    insertCfg.run(...row);
  }
  const owner = { id: "user-owner-1", username: "owner", email: "owner@example.com", isAdmin: 1 };
  const restrictedUser = { id: "user-restricted-3", username: "guest", email: "restricted@example.com", isAdmin: 0 };
  const legacyUser = { id: "user-legacy-5", username: "legacy", email: "legacy@example.com", isAdmin: 0 };
  const insUser = pdb.prepare("INSERT INTO User (id, username, email, isAdmin) VALUES (?, ?, ?, ?)");
  for (const u of [owner, restrictedUser, legacyUser]) insUser.run(u.id, u.username, u.email, u.isAdmin);
  pdb.close();

  const mockImmich = await startMockImmichServer();
  const nowMs = Date.now();
  // Exact pre-change schema: immich_backup_keys WITHOUT pingvin_user_id column!
  const hdb = new DatabaseSync(hubDbPath);
  hdb.exec(`
    CREATE TABLE share_visibility (
      share_id TEXT PRIMARY KEY,
      visibility TEXT NOT NULL DEFAULT 'private',
      category TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );
    CREATE TABLE immich_backup_keys (
      login_email TEXT PRIMARY KEY,
      immich_user_id TEXT NOT NULL,
      immich_email TEXT NOT NULL,
      api_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const insKey = hdb.prepare(
    "INSERT INTO immich_backup_keys (login_email, immich_user_id, immich_email, api_key, updated_at) VALUES (?, ?, ?, ?, ?)"
  );
  insKey.run(owner.email, "immich-u-1", "owner-photos@example.com", mockImmich.ownerKey, nowMs);
  insKey.run(restrictedUser.email, "immich-u-2", "restricted@example.com", mockImmich.restrictedKey, nowMs);
  insKey.run(legacyUser.email, "immich-u-legacy", "legacy@example.com", mockImmich.legacyKey, nowMs);
  hdb.close();

  const serverPath = path.join(REPO_ROOT, "family-hub", "server.js");
  let activeProc = null;

  async function startServer(extraEnv = {}) {
    if (activeProc) {
      activeProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 150));
      activeProc = null;
    }
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [serverPath], {
      cwd: path.join(REPO_ROOT, "family-hub"),
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^VISION_/i.test(name))),
        PORT: String(port),
        PINGVIN_DB_PATH: pingvinDbPath,
        PINGVIN_UPLOADS_DIR: uploadsDir,
        HUB_DB_PATH: hubDbPath,
        ALBUM_META_PATH: path.join(tmpDir, "album-meta.json"),
        APP_URL: baseUrl,
        ENABLE_IMMICH: "true",
        ENABLE_ARTIFACT_HOST: "true",
        ANDROID_APP_SHARE_ID: "family-hub-android",
        PHOTOS_PUBLIC_URL: "https://photos.example.test",
        IMMICH_INTERNAL_URL: mockImmich.url,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeProc = proc;
    let logs = "";
    proc.stdout.on("data", (d) => (logs += d.toString()));
    proc.stderr.on("data", (d) => (logs += d.toString()));
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`prechange family-hub exited (${proc.exitCode}):\n${logs}`);
      try {
        const r = await fetch(`${baseUrl}/api/family/health`);
        if (r.ok) return { baseUrl, proc };
      } catch {}
      await new Promise((r) => setTimeout(r, 120));
    }
    proc.kill();
    throw new Error(`prechange family-hub did not become healthy:\n${logs}`);
  }

  return {
    tmpDir,
    pingvinDbPath,
    hubDbPath,
    uploadsDir,
    serverPath,
    owner,
    restrictedUser,
    legacyUser,
    mockImmich,
    ownerCookie: `access_token=${signTestJwt(owner)}`,
    restrictedCookie: `access_token=${signTestJwt(restrictedUser)}`,
    legacyCookie: `access_token=${signTestJwt(legacyUser)}`,
    startServer,
    async stop() {
      if (activeProc) activeProc.kill("SIGTERM");
      await mockImmich.close();
      await new Promise((r) => setTimeout(r, 200));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
