"use strict";
// Immutable upload-attempt binding persisted alongside Pingvin Share creation and
// enforced atomically on Pingvin auto-reclaim deletion (P0-03).
// Written with O_EXCL ("wx") right after prisma.share.create succeeds so only the
// winning creation attempt can stamp its attemptId + creatorId + createdAt onto the share.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ATTEMPT_MARKER_FILE = void 0;
exports.RECLAIM_QUARANTINE_DIR = void 0;
exports.UPLOAD_ATTEMPT_ID_RE = void 0;
exports.normalizeCreatedAt = normalizeCreatedAt;
exports.withShareOpLock = withShareOpLock;
exports.computeReclaimGenerationKey = computeReclaimGenerationKey;
exports.readShareAttempt = readShareAttempt;
exports.persistShareAttempt = persistShareAttempt;
exports.prepareShareDirOnCreate = prepareShareDirOnCreate;
exports.prepareShareAttemptOnCreate = prepareShareAttemptOnCreate;
exports.parseReclaimOptions = parseReclaimOptions;
exports.verifyShareReclaimMatch = verifyShareReclaimMatch;
exports.inspectReclaimJournal = inspectReclaimJournal;
exports.readReclaimJournal = readReclaimJournal;
exports.inspectShareAttemptDir = inspectShareAttemptDir;
exports.hasMatchingOrphanShareDir = hasMatchingOrphanShareDir;
exports.writeReclaimIntent = writeReclaimIntent;
exports.abortReclaimIntent = abortReclaimIntent;
exports.markReclaimDbDeleted = markReclaimDbDeleted;
exports.quarantineReclaimShareDir = quarantineReclaimShareDir;
exports.beginReclaimCleanup = beginReclaimCleanup;
exports.resumeReclaimQuarantine = resumeReclaimQuarantine;
exports.finishReclaimCleanup = finishReclaimCleanup;
exports.fsyncDir = fsyncDir;
exports.ensureDirDurable = ensureDirDurable;

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ATTEMPT_MARKER_FILE = ".hub-attempt.json";
const RECLAIM_QUARANTINE_DIR = ".hub-reclaim-quarantine";
const UPLOAD_ATTEMPT_ID_RE = /^[a-zA-Z0-9_-]{12,80}$/;
const SHARE_ID_SAFE_RE = /^[a-zA-Z0-9_-]{1,128}$/;

exports.ATTEMPT_MARKER_FILE = ATTEMPT_MARKER_FILE;
exports.RECLAIM_QUARANTINE_DIR = RECLAIM_QUARANTINE_DIR;
exports.UPLOAD_ATTEMPT_ID_RE = UPLOAD_ATTEMPT_ID_RE;

const shareOpLocks = new Map();

function pathExistsLstat(targetPath) {
    try {
        fs.lstatSync(targetPath);
        return true;
    }
    catch (err) {
        if (err && err.code === "ENOENT") return false;
        throw err;
    }
}

function fsyncDir(dirPath) {
    let fd = null;
    try {
        fd = fs.openSync(dirPath, "r");
    }
    catch (err) {
        if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EISDIR")) {
            return;
        }
        throw err;
    }
    try {
        fs.fsyncSync(fd);
    }
    catch (err) {
        if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EBADF" || err.code === "EINVAL")) {
            return;
        }
        throw err;
    }
    finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            }
            catch {}
        }
    }
}

function ensureDirDurable(dirPath) {
    const resolved = path.resolve(dirPath);
    if (pathExistsLstat(resolved)) {
        return false;
    }
    const parentDir = path.dirname(resolved);
    if (parentDir && parentDir !== resolved && !pathExistsLstat(parentDir)) {
        ensureDirDurable(parentDir);
    }
    fs.mkdirSync(resolved, { recursive: true });
    if (parentDir && parentDir !== resolved) {
        fsyncDir(parentDir);
    }
    fsyncDir(resolved);
    return true;
}

async function withShareOpLock(shareId, fn) {
    const key = typeof shareId === "string" && shareId.trim() ? shareId.trim() : "";
    if (!key) {
        return await fn();
    }
    const prev = shareOpLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
        release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    shareOpLocks.set(key, tail);
    await prev.catch(() => {});
    try {
        return await fn();
    }
    finally {
        release();
        if (shareOpLocks.get(key) === tail) {
            shareOpLocks.delete(key);
        }
    }
}

function normalizeCreatedAt(createdAt) {
    if (createdAt instanceof Date) {
        return String(createdAt.getTime());
    }
    if (typeof createdAt === "number" && Number.isFinite(createdAt)) {
        return String(Math.trunc(createdAt));
    }
    if (typeof createdAt === "string" && createdAt.trim()) {
        const asNum = Number(createdAt);
        if (Number.isFinite(asNum)) return String(Math.trunc(asNum));
        const parsed = Date.parse(createdAt);
        if (Number.isFinite(parsed)) return String(parsed);
        return createdAt.trim();
    }
    return "";
}

function resolveShareDir(shareDirRoot, shareId) {
    if (typeof shareId !== "string" || !SHARE_ID_SAFE_RE.test(shareId)) {
        return null;
    }
    const root = path.resolve(shareDirRoot);
    const shareDir = path.resolve(root, shareId);
    if (!shareDir.startsWith(root + path.sep)) {
        return null;
    }
    return { root, shareDir };
}

function resolveMarkerPath(shareDirRoot, shareId) {
    const resolved = resolveShareDir(shareDirRoot, shareId);
    if (!resolved) return null;
    const markerPath = path.resolve(resolved.shareDir, ATTEMPT_MARKER_FILE);
    if (!markerPath.startsWith(resolved.shareDir + path.sep)) {
        return null;
    }
    return markerPath;
}

function readShareAttempt(shareDirRoot, shareId) {
    const markerPath = resolveMarkerPath(shareDirRoot, shareId);
    if (!markerPath) return null;
    try {
        if (!fs.existsSync(markerPath)) return null;
        const raw = fs.readFileSync(markerPath, "utf8");
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const attemptId = typeof parsed.attemptId === "string" ? parsed.attemptId.trim() : "";
        if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) return null;
        return {
            shareId: typeof parsed.shareId === "string" ? parsed.shareId.trim() : "",
            attemptId,
            creatorId: typeof parsed.creatorId === "string" ? parsed.creatorId.trim() : "",
            createdAt: normalizeCreatedAt(parsed.createdAt),
        };
    }
    catch {
        return null;
    }
}

function persistShareAttempt(shareDirRoot, shareTuple, rawAttemptId) {
    const attemptId = String(rawAttemptId || "").trim();
    if (!attemptId || !UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
        return false;
    }
    if (!shareTuple || typeof shareTuple.id !== "string" || !shareTuple.id.trim()) {
        return false;
    }
    const markerPath = resolveMarkerPath(shareDirRoot, shareTuple.id);
    if (!markerPath) return false;
    ensureDirDurable(path.dirname(markerPath));
    const payload = JSON.stringify({
        version: 1,
        shareId: shareTuple.id,
        attemptId,
        creatorId: shareTuple.creatorId ? String(shareTuple.creatorId) : "",
        createdAt: normalizeCreatedAt(shareTuple.createdAt),
    });
    // Exclusive create ("wx") with fsync barrier: immutable once written; durable before returning.
    let fd = null;
    try {
        fd = fs.openSync(markerPath, "wx", 0o644);
        fs.writeFileSync(fd, payload, { encoding: "utf8" });
        fs.fsyncSync(fd);
    }
    catch (err) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch {}
            fd = null;
            try { fs.unlinkSync(markerPath); } catch {}
        }
        throw err;
    }
    finally {
        if (fd !== null) {
            fs.closeSync(fd);
        }
    }
    fsyncDir(path.dirname(markerPath));
    return true;
}

function quarantineOrphanShareDir(shareDirRoot, shareId) {
    const resolved = resolveShareDir(shareDirRoot, shareId);
    if (!resolved) {
        throw new Error("invalid_share_id");
    }
    const { root, shareDir } = resolved;
    if (!pathExistsLstat(shareDir)) {
        return { quarantined: false, reason: "absent" };
    }
    const quarantineRoot = path.resolve(root, RECLAIM_QUARANTINE_DIR);
    if (!quarantineRoot.startsWith(root + path.sep)) {
        throw new Error("invalid_quarantine_root");
    }
    ensureDirDurable(quarantineRoot);

    const marker = readShareAttempt(shareDirRoot, shareId);
    if (marker && marker.shareId === shareId && marker.createdAt && marker.attemptId) {
        const paths = resolveQuarantinePaths(shareDirRoot, shareId, marker.createdAt, marker.attemptId);
        if (paths && !pathExistsLstat(paths.quarantineAbsDir)) {
            fs.renameSync(shareDir, paths.quarantineAbsDir);
            if (pathExistsLstat(shareDir) || !pathExistsLstat(paths.quarantineAbsDir)) {
                throw new Error("share_dir_quarantine_incomplete");
            }
            fsyncDir(path.dirname(shareDir));
            fsyncDir(quarantineRoot);
            writeJournalAtomic(paths.journalPath, {
                version: 1,
                stage: "quarantined",
                shareId,
                attemptId: marker.attemptId,
                creatorId: marker.creatorId,
                createdAt: marker.createdAt,
                quarantineRelId: paths.quarantineRelId,
                updatedAt: Date.now(),
            });
            return { quarantined: true, mode: "generation_handoff", quarantineAbsDir: paths.quarantineAbsDir, journalPath: paths.journalPath };
        }
    }

    const orphanName = `orphan-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
    const orphanAbsDir = path.resolve(quarantineRoot, orphanName);
    if (!orphanAbsDir.startsWith(quarantineRoot + path.sep)) {
        throw new Error("invalid_orphan_quarantine_path");
    }
    fs.renameSync(shareDir, orphanAbsDir);
    if (pathExistsLstat(shareDir) || !pathExistsLstat(orphanAbsDir)) {
        throw new Error("share_dir_quarantine_incomplete");
    }
    fsyncDir(path.dirname(shareDir));
    fsyncDir(quarantineRoot);
    try {
        fs.rmSync(orphanAbsDir, { recursive: true, force: true });
    }
    catch {
        // Old files remain safely isolated outside the live shareId directory.
    }
    return { quarantined: true, mode: "orphan_evacuated", quarantineAbsDir: orphanAbsDir };
}

function prepareShareDirOnCreate(shareDirRoot, shareId) {
    const resolved = resolveShareDir(shareDirRoot, shareId);
    if (!resolved) {
        throw new Error("invalid_share_id");
    }
    const { root, shareDir } = resolved;
    fs.mkdirSync(root, { recursive: true });
    if (pathExistsLstat(shareDir)) {
        quarantineOrphanShareDir(shareDirRoot, shareId);
    }
    if (pathExistsLstat(shareDir)) {
        throw new Error("share_dir_quarantine_incomplete");
    }
    // Non-recursive mkdir enforces that a brand-new clean directory is created and never silently reuses leftovers.
    fs.mkdirSync(shareDir, { recursive: false });
    return shareDir;
}

function prepareShareAttemptOnCreate(shareDirRoot, shareTuple, rawAttemptId) {
    if (!shareTuple || typeof shareTuple.id !== "string" || !shareTuple.id.trim()) {
        return false;
    }
    const markerPath = resolveMarkerPath(shareDirRoot, shareTuple.id);
    if (markerPath && fs.existsSync(markerPath)) {
        const existing = readShareAttempt(shareDirRoot, shareTuple.id);
        const newCreatedAt = normalizeCreatedAt(shareTuple.createdAt);
        // After prisma.share.create succeeds with a new unique Share row, any leftover marker
        // from an earlier deleted share generation (different createdAt or unreadable) must be purged.
        if (!existing || !newCreatedAt || existing.createdAt !== newCreatedAt) {
            try {
                fs.unlinkSync(markerPath);
            }
            catch {}
        }
    }
    return persistShareAttempt(shareDirRoot, shareTuple, rawAttemptId);
}

function readHeader(headers, name) {
    if (!headers || typeof headers !== "object") return "";
    const direct = headers[name];
    if (typeof direct === "string") return direct.trim();
    if (Array.isArray(direct) && direct.length > 0) return String(direct[0] || "").trim();
    const lowerName = name.toLowerCase();
    for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === lowerName) {
            const v = headers[k];
            if (typeof v === "string") return v.trim();
            if (Array.isArray(v) && v.length > 0) return String(v[0] || "").trim();
        }
    }
    return "";
}

function parseReclaimOptions(headers, user) {
    const mode = readHeader(headers, "x-reclaim-mode");
    const reclaimAttemptId = readHeader(headers, "x-reclaim-attempt-id");
    const uploadAttemptId = readHeader(headers, "x-upload-attempt-id");
    const rawCreatedAt = readHeader(headers, "x-reclaim-created-at");
    const isReclaim = Boolean(mode || reclaimAttemptId || uploadAttemptId || rawCreatedAt);
    if (!isReclaim) {
        return null;
    }
    const attemptId = reclaimAttemptId || uploadAttemptId;
    const createdAt = normalizeCreatedAt(rawCreatedAt);
    const userId = user && user.id ? String(user.id).trim() : "";
    const valid = Boolean(UPLOAD_ATTEMPT_ID_RE.test(attemptId) && createdAt);
    return {
        isReclaim: true,
        attemptId,
        createdAt,
        userId,
        valid,
    };
}

function verifyShareReclaimMatch(shareDirRoot, share, reclaimOptions) {
    if (!reclaimOptions || !reclaimOptions.isReclaim || !reclaimOptions.valid) {
        return { ok: false, reason: "invalid_reclaim_identity" };
    }
    if (!share || typeof share.id !== "string" || !share.id.trim()) {
        return { ok: false, reason: "share_missing" };
    }
    const shareCreatorId = share.creatorId ? String(share.creatorId).trim() : "";
    if (reclaimOptions.userId && shareCreatorId !== reclaimOptions.userId) {
        return { ok: false, reason: "creator_mismatch" };
    }
    const shareCreatedAt = normalizeCreatedAt(share.createdAt);
    if (!shareCreatedAt || shareCreatedAt !== reclaimOptions.createdAt) {
        return { ok: false, reason: "created_at_mismatch" };
    }
    const dirCheck = inspectShareAttemptDir(shareDirRoot, share.id, {
        isReclaim: true,
        valid: true,
        attemptId: reclaimOptions.attemptId,
        createdAt: shareCreatedAt,
        userId: shareCreatorId,
    });
    if (dirCheck.status === "read_error") {
        return { ok: false, isReadError: true, reason: dirCheck.reason, error: dirCheck.error };
    }
    if (dirCheck.status === "absent" || dirCheck.status === "marker_missing") {
        return { ok: false, reason: "attempt_marker_missing" };
    }
    if (dirCheck.status !== "matched") {
        return { ok: false, reason: "attempt_marker_mismatch" };
    }
    return { ok: true, reason: "matched", createdAt: shareCreatedAt };
}

function computeReclaimGenerationKey(shareId, createdAt, attemptId) {
    const sid = typeof shareId === "string" ? shareId.trim() : "";
    const cat = normalizeCreatedAt(createdAt);
    const att = typeof attemptId === "string" ? attemptId.trim() : "";
    if (!SHARE_ID_SAFE_RE.test(sid) || !cat || !UPLOAD_ATTEMPT_ID_RE.test(att)) {
        return "";
    }
    return crypto
        .createHash("sha256")
        .update(`${sid}\0${cat}\0${att}`, "utf8")
        .digest("hex");
}

function resolveQuarantinePaths(shareDirRoot, shareId, createdAt, attemptId) {
    const genKey = computeReclaimGenerationKey(shareId, createdAt, attemptId);
    if (!genKey) return null;
    const root = path.resolve(shareDirRoot);
    const quarantineRoot = path.resolve(root, RECLAIM_QUARANTINE_DIR);
    if (!quarantineRoot.startsWith(root + path.sep)) return null;
    const journalPath = path.resolve(quarantineRoot, `${genKey}.json`);
    const quarantineAbsDir = path.resolve(quarantineRoot, genKey);
    if (!journalPath.startsWith(quarantineRoot + path.sep) || !quarantineAbsDir.startsWith(quarantineRoot + path.sep)) {
        return null;
    }
    return {
        genKey,
        quarantineRoot,
        journalPath,
        quarantineRelId: `${RECLAIM_QUARANTINE_DIR}/${genKey}`,
        quarantineAbsDir,
    };
}

function writeJournalAtomic(journalPath, payloadObj) {
    const parentDir = path.dirname(journalPath);
    ensureDirDurable(parentDir);
    const tmpPath = `${journalPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
    const payload = JSON.stringify(payloadObj);
    let fd = null;
    try {
        fd = fs.openSync(tmpPath, "wx", 0o644);
        fs.writeFileSync(fd, payload, { encoding: "utf8" });
        fs.fsyncSync(fd);
    }
    catch (err) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch {}
            fd = null;
        }
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
    }
    finally {
        if (fd !== null) {
            fs.closeSync(fd);
        }
    }
    try {
        fs.renameSync(tmpPath, journalPath);
    }
    catch (err) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
    }
    fsyncDir(parentDir);
}

function inspectReclaimJournal(shareDirRoot, shareId, reclaimOptions) {
    if (!reclaimOptions || !reclaimOptions.isReclaim || !reclaimOptions.valid) {
        return { status: "invalid", reason: "invalid_reclaim_identity", journal: null };
    }
    const paths = resolveQuarantinePaths(shareDirRoot, shareId, reclaimOptions.createdAt, reclaimOptions.attemptId);
    if (!paths) {
        return { status: "invalid", reason: "invalid_reclaim_quarantine_paths", journal: null };
    }
    try {
        fs.lstatSync(paths.journalPath);
    }
    catch (err) {
        if (err && err.code === "ENOENT") {
            return { status: "absent", journal: null };
        }
        return { status: "read_error", reason: "journal_stat_failed", error: err, journal: null };
    }
    let raw;
    try {
        raw = fs.readFileSync(paths.journalPath, "utf8");
    }
    catch (err) {
        if (err && err.code === "ENOENT") {
            return { status: "absent", journal: null };
        }
        return { status: "read_error", reason: "journal_read_failed", error: err, journal: null };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return { status: "corrupt", reason: "journal_corrupt_json", journal: null };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { status: "corrupt", reason: "journal_corrupt_shape", journal: null };
    }
    const parsedShareId = typeof parsed.shareId === "string" ? parsed.shareId.trim() : "";
    const parsedAttemptId = typeof parsed.attemptId === "string" ? parsed.attemptId.trim() : "";
    const parsedCreatedAt = normalizeCreatedAt(parsed.createdAt);
    const parsedCreatorId = typeof parsed.creatorId === "string" ? parsed.creatorId.trim() : "";
    const parsedStage = typeof parsed.stage === "string" ? parsed.stage.trim() : "";
    if (
        parsedShareId !== shareId ||
        parsedAttemptId !== reclaimOptions.attemptId ||
        parsedCreatedAt !== reclaimOptions.createdAt ||
        (parsedStage !== "pending_delete" && parsedStage !== "db_deleted" && parsedStage !== "quarantined")
    ) {
        return { status: "corrupt", reason: "journal_identity_mismatch", journal: null };
    }
    return {
        status: "found",
        journal: {
            ...paths,
            shareId: parsedShareId,
            attemptId: parsedAttemptId,
            creatorId: parsedCreatorId,
            createdAt: parsedCreatedAt,
            stage: parsedStage,
        },
    };
}

function readReclaimJournal(shareDirRoot, shareId, reclaimOptions) {
    const res = inspectReclaimJournal(shareDirRoot, shareId, reclaimOptions);
    return res.status === "found" ? res.journal : null;
}

function inspectShareAttemptDir(shareDirRoot, shareId, reclaimOptions) {
    if (!reclaimOptions || !reclaimOptions.isReclaim || !reclaimOptions.valid) {
        return { status: "invalid", reason: "invalid_reclaim_identity", marker: null };
    }
    const resolved = resolveShareDir(shareDirRoot, shareId);
    if (!resolved) {
        return { status: "invalid", reason: "invalid_share_id", marker: null };
    }
    const { shareDir } = resolved;
    try {
        fs.lstatSync(shareDir);
    }
    catch (err) {
        if (err && err.code === "ENOENT") {
            return { status: "absent", marker: null };
        }
        return { status: "read_error", reason: "share_dir_stat_failed", error: err, marker: null };
    }
    const markerPath = resolveMarkerPath(shareDirRoot, shareId);
    if (!markerPath) {
        return { status: "invalid", reason: "invalid_marker_path", marker: null };
    }
    try {
        fs.lstatSync(markerPath);
    }
    catch (err) {
        if (err && err.code === "ENOENT") {
            return { status: "marker_missing", reason: "orphan_dir_marker_missing", marker: null };
        }
        return { status: "read_error", reason: "marker_stat_failed", error: err, marker: null };
    }
    let raw;
    try {
        raw = fs.readFileSync(markerPath, "utf8");
    }
    catch (err) {
        if (err && err.code === "ENOENT") {
            return { status: "marker_missing", reason: "orphan_dir_marker_missing", marker: null };
        }
        return { status: "read_error", reason: "marker_read_failed", error: err, marker: null };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return { status: "marker_mismatch", reason: "orphan_dir_marker_invalid", marker: null };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { status: "marker_mismatch", reason: "orphan_dir_marker_invalid", marker: null };
    }
    const attemptId = typeof parsed.attemptId === "string" ? parsed.attemptId.trim() : "";
    if (!UPLOAD_ATTEMPT_ID_RE.test(attemptId)) {
        return { status: "marker_mismatch", reason: "orphan_dir_marker_invalid", marker: null };
    }
    const marker = {
        shareId: typeof parsed.shareId === "string" ? parsed.shareId.trim() : "",
        attemptId,
        creatorId: typeof parsed.creatorId === "string" ? parsed.creatorId.trim() : "",
        createdAt: normalizeCreatedAt(parsed.createdAt),
    };
    if (
        marker.shareId !== shareId ||
        marker.attemptId !== reclaimOptions.attemptId ||
        marker.createdAt !== reclaimOptions.createdAt
    ) {
        return { status: "marker_mismatch", reason: "orphan_dir_marker_mismatch", marker: null };
    }
    if (reclaimOptions.userId && marker.creatorId && marker.creatorId !== reclaimOptions.userId) {
        return { status: "marker_mismatch", reason: "orphan_dir_creator_mismatch", marker: null };
    }
    return { status: "matched", marker };
}

function hasMatchingOrphanShareDir(shareDirRoot, shareId, reclaimOptions) {
    const res = inspectShareAttemptDir(shareDirRoot, shareId, reclaimOptions);
    return res.status === "matched" ? res.marker : null;
}

function extractStageIdentity(shareOrMarker, reclaimOptions) {
    const shareId = shareOrMarker && typeof shareOrMarker.id === "string"
        ? shareOrMarker.id.trim()
        : shareOrMarker && typeof shareOrMarker.shareId === "string"
        ? shareOrMarker.shareId.trim()
        : "";
    const createdAt = normalizeCreatedAt(
        (shareOrMarker && shareOrMarker.createdAt) || (reclaimOptions && reclaimOptions.createdAt)
    );
    const creatorId = shareOrMarker && shareOrMarker.creatorId
        ? String(shareOrMarker.creatorId).trim()
        : reclaimOptions && reclaimOptions.userId
        ? String(reclaimOptions.userId).trim()
        : "";
    const attemptId = reclaimOptions && reclaimOptions.attemptId ? String(reclaimOptions.attemptId).trim() : "";
    return { shareId, createdAt, creatorId, attemptId };
}

function writeReclaimIntent(shareDirRoot, shareOrMarker, reclaimOptions) {
    const { shareId, createdAt, creatorId, attemptId } = extractStageIdentity(shareOrMarker, reclaimOptions);
    const paths = resolveQuarantinePaths(shareDirRoot, shareId, createdAt, attemptId);
    if (!paths) {
        throw new Error("invalid_reclaim_quarantine_paths");
    }
    ensureDirDurable(paths.quarantineRoot);
    writeJournalAtomic(paths.journalPath, {
        version: 1,
        stage: "pending_delete",
        shareId,
        attemptId,
        creatorId,
        createdAt,
        quarantineRelId: paths.quarantineRelId,
        updatedAt: Date.now(),
    });
    return {
        ...paths,
        shareId,
        attemptId,
        creatorId,
        createdAt,
        stage: "pending_delete",
    };
}

function abortReclaimIntent(shareDirRoot, intentStage) {
    if (!intentStage || intentStage.stage !== "pending_delete" || !intentStage.journalPath || !intentStage.quarantineAbsDir) {
        return false;
    }
    if (pathExistsLstat(intentStage.quarantineAbsDir)) {
        return false;
    }
    try {
        fs.rmSync(intentStage.journalPath, { force: true });
        fsyncDir(path.dirname(intentStage.journalPath));
        return true;
    }
    catch {
        return false;
    }
}

function markReclaimDbDeleted(shareDirRoot, stageObj) {
    if (!stageObj || !stageObj.journalPath || !stageObj.quarantineRoot) {
        throw new Error("invalid_reclaim_stage");
    }
    ensureDirDurable(stageObj.quarantineRoot);
    writeJournalAtomic(stageObj.journalPath, {
        version: 1,
        stage: "db_deleted",
        shareId: stageObj.shareId,
        attemptId: stageObj.attemptId,
        creatorId: stageObj.creatorId,
        createdAt: stageObj.createdAt,
        quarantineRelId: stageObj.quarantineRelId,
        updatedAt: Date.now(),
    });
    return {
        ...stageObj,
        stage: "db_deleted",
    };
}

function stageReclaimOpts(stageObj) {
    return {
        isReclaim: true,
        valid: true,
        attemptId: stageObj.attemptId,
        createdAt: stageObj.createdAt,
        userId: stageObj.creatorId || "",
    };
}

function quarantineReclaimShareDir(shareDirRoot, stageObj, reclaimOptions, shareRowExists) {
    if (!stageObj || !reclaimOptions || !reclaimOptions.isReclaim || !reclaimOptions.valid) {
        return { ok: false, reason: "invalid_reclaim_identity" };
    }
    if (reclaimOptions.userId && stageObj.creatorId && stageObj.creatorId !== reclaimOptions.userId) {
        return { ok: false, reason: "creator_mismatch" };
    }
    const resolved = resolveShareDir(shareDirRoot, stageObj.shareId);
    if (!resolved) {
        return { ok: false, reason: "invalid_share_id" };
    }
    const { shareDir } = resolved;
    const matchOpts = stageReclaimOpts(stageObj);

    if (stageObj.stage === "quarantined") {
        // Confirm the old generation is NOT still sitting unmoved in the live shareDir.
        const liveCheck = inspectShareAttemptDir(shareDirRoot, stageObj.shareId, matchOpts);
        if (liveCheck.status === "read_error") {
            throw liveCheck.error || new Error(liveCheck.reason);
        }
        if (liveCheck.status === "matched") {
            return { ok: false, reason: "reclaim_quarantine_move_incomplete" };
        }
        return {
            ok: true,
            stage: {
                ...stageObj,
                stage: "quarantined",
            },
        };
    }

    // Already quarantined into the generation-isolated directory (e.g., via create() handoff or earlier move):
    if (pathExistsLstat(stageObj.quarantineAbsDir)) {
        const liveCheck = inspectShareAttemptDir(shareDirRoot, stageObj.shareId, matchOpts);
        if (liveCheck.status === "read_error") {
            throw liveCheck.error || new Error(liveCheck.reason);
        }
        if (liveCheck.status === "matched") {
            return { ok: false, reason: "reclaim_quarantine_move_incomplete" };
        }
        ensureDirDurable(stageObj.quarantineRoot);
        fsyncDir(path.dirname(shareDir));
        fsyncDir(stageObj.quarantineRoot);
        writeJournalAtomic(stageObj.journalPath, {
            version: 1,
            stage: "quarantined",
            shareId: stageObj.shareId,
            attemptId: stageObj.attemptId,
            creatorId: stageObj.creatorId,
            createdAt: stageObj.createdAt,
            quarantineRelId: stageObj.quarantineRelId,
            updatedAt: Date.now(),
        });
        return {
            ok: true,
            stage: {
                ...stageObj,
                stage: "quarantined",
            },
        };
    }

    // Quarantine dir does not exist yet: inspect live shareDir with read-error vs mismatch distinction.
    const liveCheck = inspectShareAttemptDir(shareDirRoot, stageObj.shareId, matchOpts);
    if (liveCheck.status === "read_error") {
        throw liveCheck.error || new Error(liveCheck.reason);
    }
    if (liveCheck.status === "absent") {
        // Confirmed absent: neither quarantine dir nor live dir exists on disk.
        ensureDirDurable(stageObj.quarantineRoot);
        fsyncDir(path.dirname(shareDir));
        writeJournalAtomic(stageObj.journalPath, {
            version: 1,
            stage: "quarantined",
            shareId: stageObj.shareId,
            attemptId: stageObj.attemptId,
            creatorId: stageObj.creatorId,
            createdAt: stageObj.createdAt,
            quarantineRelId: stageObj.quarantineRelId,
            updatedAt: Date.now(),
        });
        return {
            ok: true,
            stage: {
                ...stageObj,
                stage: "quarantined",
            },
        };
    }

    // Live shareDir STILL exists on disk while quarantine dir does NOT exist:
    // If another live Share DB row now occupies shareId, or the live dir marker is missing/mismatched,
    // NEVER touch shareDir, NEVER advance stage, NEVER delete journal!
    if (shareRowExists || liveCheck.status !== "matched") {
        return { ok: false, reason: shareRowExists ? "share_dir_identity_mismatch" : (liveCheck.reason || "share_dir_identity_mismatch") };
    }

    ensureDirDurable(stageObj.quarantineRoot);
    fs.renameSync(shareDir, stageObj.quarantineAbsDir);
    if (pathExistsLstat(shareDir) || !pathExistsLstat(stageObj.quarantineAbsDir)) {
        throw new Error("reclaim_quarantine_move_incomplete");
    }
    fsyncDir(path.dirname(shareDir));
    fsyncDir(stageObj.quarantineRoot);
    writeJournalAtomic(stageObj.journalPath, {
        version: 1,
        stage: "quarantined",
        shareId: stageObj.shareId,
        attemptId: stageObj.attemptId,
        creatorId: stageObj.creatorId,
        createdAt: stageObj.createdAt,
        quarantineRelId: stageObj.quarantineRelId,
        updatedAt: Date.now(),
    });
    return {
        ok: true,
        stage: {
            ...stageObj,
            stage: "quarantined",
        },
    };
}

function beginReclaimCleanup(shareDirRoot, shareOrMarker, reclaimOptions) {
    const { shareId, createdAt, creatorId, attemptId } = extractStageIdentity(shareOrMarker, reclaimOptions);
    const paths = resolveQuarantinePaths(shareDirRoot, shareId, createdAt, attemptId);
    if (!paths) {
        throw new Error("invalid_reclaim_quarantine_paths");
    }
    const dbDeletedStage = markReclaimDbDeleted(shareDirRoot, {
        ...paths,
        shareId,
        attemptId,
        creatorId,
        createdAt,
        stage: "db_deleted",
    });
    const res = quarantineReclaimShareDir(shareDirRoot, dbDeletedStage, reclaimOptions, false);
    if (!res.ok) {
        const err = new Error(res.reason || "share_dir_identity_mismatch");
        err.code = res.reason || "share_dir_identity_mismatch";
        throw err;
    }
    return res.stage;
}

function resumeReclaimQuarantine(shareDirRoot, journal, reclaimOptions, shareRowExists) {
    return quarantineReclaimShareDir(shareDirRoot, journal, reclaimOptions, shareRowExists);
}

function finishReclaimCleanup(shareDirRoot, stage) {
    if (!stage || !stage.quarantineAbsDir || !stage.journalPath) {
        throw new Error("invalid_reclaim_stage");
    }
    if (stage.stage !== "quarantined") {
        throw new Error("reclaim_stage_not_quarantined");
    }
    if (pathExistsLstat(stage.quarantineAbsDir)) {
        throw new Error("reclaim_quarantine_cleanup_incomplete");
    }
    if (stage.shareId && stage.attemptId && stage.createdAt) {
        const liveCheck = inspectShareAttemptDir(shareDirRoot, stage.shareId, stageReclaimOpts(stage));
        if (liveCheck.status === "read_error") {
            throw liveCheck.error || new Error(liveCheck.reason);
        }
        if (liveCheck.status === "matched") {
            throw new Error("reclaim_live_dir_still_present");
        }
    }
    fs.rmSync(stage.journalPath, { force: true });
    fsyncDir(path.dirname(stage.journalPath));
    return true;
}
