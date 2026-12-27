"use strict";
// Folder uploads keep their layout by sending a POSIX relative path as the Pingvin file name
// ("旅行/照片/a.jpg"). Pingvin stores the name verbatim, keeps the bytes under the file UUID and
// uses the name as the ZIP entry, so the folder tree survives without patching Pingvin.
// The same rules are mirrored in public/app.js (normalizeShareRelPath); tests/share-folder.mjs
// checks that both implementations agree.

const SHARE_REL_PATH_MAX_LENGTH = 1024;
const SHARE_REL_PATH_MAX_SEGMENT = 255;
const SHARE_REL_PATH_MAX_DEPTH = 32;
// eslint-disable-next-line no-control-regex
const SHARE_REL_PATH_CONTROL_RE = /[\u0000-\u001f\u007f]/;

function normalizeShareRelPath(raw) {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, error: "empty" };
  if (raw.length > SHARE_REL_PATH_MAX_LENGTH) return { ok: false, error: "too_long" };
  if (SHARE_REL_PATH_CONTROL_RE.test(raw)) return { ok: false, error: "control_char" };
  if (raw.includes("\\")) return { ok: false, error: "backslash" };
  if (raw.startsWith("/")) return { ok: false, error: "absolute" };
  const segments = raw.split("/");
  if (segments.length > SHARE_REL_PATH_MAX_DEPTH) return { ok: false, error: "too_deep" };
  for (const seg of segments) {
    if (!seg) return { ok: false, error: "empty_segment" };
    if (seg === "." || seg === "..") return { ok: false, error: "dot_segment" };
    if (seg.length > SHARE_REL_PATH_MAX_SEGMENT) return { ok: false, error: "segment_too_long" };
  }
  if (segments.length > 1 && /^[A-Za-z]:$/.test(segments[0])) return { ok: false, error: "drive_letter" };
  const base = segments[segments.length - 1];
  return { ok: true, path: segments.join("/"), segments, dir: segments.slice(0, -1).join("/"), base };
}

// Validates the `name` query of a Pingvin chunk upload as seen by forward_auth
// (X-Forwarded-Uri keeps the raw query). Missing name is left to Pingvin.
function validateShareUploadUri(rawUri) {
  const uri = String(rawUri || "");
  const q = uri.indexOf("?");
  if (q < 0) return { ok: true, name: null };
  let params;
  try {
    params = new URLSearchParams(uri.slice(q + 1));
  } catch {
    return { ok: false, error: "bad_query" };
  }
  const names = params.getAll("name");
  if (names.length === 0) return { ok: true, name: null };
  if (names.length > 1) return { ok: false, error: "duplicate_name" };
  const res = normalizeShareRelPath(names[0]);
  return res.ok ? { ok: true, name: res.path } : { ok: false, error: res.error };
}

module.exports = {
  SHARE_REL_PATH_MAX_LENGTH,
  SHARE_REL_PATH_MAX_SEGMENT,
  SHARE_REL_PATH_MAX_DEPTH,
  normalizeShareRelPath,
  validateShareUploadUri,
};
