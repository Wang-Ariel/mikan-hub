"use strict";
// Orange Hub add-on: profile pictures for Google (id_token "picture") and
// personal Microsoft accounts (Graph /me/photo via a consumers-only app).
// Stored under DATA_DIRECTORY/avatars as <userId>.img + <userId>.json.
Object.defineProperty(exports, "__esModule", { value: true });
exports.hint = hint;
exports.afterLogin = afterLogin;
exports.mount = mount;
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const common_1 = require("@nestjs/common");
const constants_1 = require("./constants");

const logger = new common_1.Logger("Avatars");
const AVATAR_DIR = path.resolve(constants_1.DATA_DIRECTORY, "avatars");
const MSA_CONFIG_FILE = path.resolve(constants_1.DATA_DIRECTORY, "avatar-msa.json");
const MSA_AUTHORITY = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const DAY = 24 * 60 * 60 * 1000;
const MSA_RECHECK_MS = 7 * DAY;
const MSA_DECLINE_BACKOFF_MS = 30 * DAY;
const TOKEN_GRACE_MS = 30 * DAY;
const MAX_BYTES = 2 * 1024 * 1024;
const USER_ID_RE = /^[0-9a-f-]{36}$/i;
const CONSUMER_DOMAIN_RE = /^(outlook|hotmail|live|msn|passport)\./i;
const pending = new Map();

function loadMsaConfig() {
    try {
        const cfg = JSON.parse(fs.readFileSync(MSA_CONFIG_FILE, "utf8"));
        return cfg.clientId && cfg.clientSecret && cfg.redirectUri ? cfg : null;
    }
    catch {
        return null;
    }
}
function isPersonalMicrosoftAccount(claims) {
    const idp = String(claims.idp || "");
    // Public well-known Microsoft Consumer Accounts (MSA) tenant GUID (not a private tenant).
    if (idp.includes("9188040d-6c67-4c5b-b112-36a304b66dad") || idp.includes("live.com"))
        return true;
    if (idp)
        return false;
    return CONSUMER_DOMAIN_RE.test(String(claims.email || "").split("@")[1] || "");
}
function hint(provider, claims) {
    return {
        picture: provider === "google" ? claims.picture : undefined,
        msa: provider === "microsoft" && isPersonalMicrosoftAccount(claims),
    };
}
function metaPath(userId) {
    return path.join(AVATAR_DIR, `${userId}.json`);
}
function imagePath(userId) {
    return path.join(AVATAR_DIR, `${userId}.img`);
}
function readMeta(userId) {
    try {
        return JSON.parse(fs.readFileSync(metaPath(userId), "utf8"));
    }
    catch {
        return {};
    }
}
function writeMeta(userId, patch) {
    fs.mkdirSync(AVATAR_DIR, { recursive: true });
    const meta = { ...readMeta(userId), ...patch };
    fs.writeFileSync(metaPath(userId), JSON.stringify(meta, null, 2));
    return meta;
}
async function download(url, headers) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (res.status === 404)
        return null;
    if (!res.ok)
        throw new Error(`GET ${url} -> ${res.status}`);
    const contentType = res.headers.get("content-type") || "";
    if (!contentType.startsWith("image/"))
        throw new Error(`GET ${url} returned ${contentType}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES)
        throw new Error(`GET ${url} returned ${buf.length} bytes`);
    return { buf, contentType };
}
function saveImage(userId, image, source) {
    fs.mkdirSync(AVATAR_DIR, { recursive: true });
    const tmp = `${imagePath(userId)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, image.buf);
    fs.renameSync(tmp, imagePath(userId));
    writeMeta(userId, {
        source,
        contentType: image.contentType,
        updatedAt: Date.now(),
        etag: crypto.createHash("sha1").update(image.buf).digest("hex").slice(0, 16),
    });
    logger.log(`Saved ${source} avatar for user ${userId}`);
}
async function saveGooglePicture(userId, picture) {
    // Google serves the picture at any size via the "=s<px>-c" suffix.
    const url = /=s\d+(-c)?$/.test(picture) ? picture.replace(/=s\d+(-c)?$/, "=s256-c") : picture;
    const image = await download(url);
    if (image)
        saveImage(userId, image, "google");
}
// Called by the OAuth callback after a successful sign in; returns the URL to
// redirect to, which is a one-off hop through the consumers endpoint when a
// personal Microsoft account still needs its photo fetched.
async function afterLogin(prisma, user, appUrl) {
    try {
        const link = await prisma.oAuthUser.findFirst({
            where: { provider: user.provider, providerUserId: String(user.providerId) },
        });
        const userId = link?.userId;
        const avatarHint = user.avatarHint || {};
        if (!userId)
            return appUrl;
        if (avatarHint.picture) {
            await saveGooglePicture(userId, avatarHint.picture).catch((e) => logger.warn(`Google avatar for ${userId}: ${e.message}`));
        }
        if (avatarHint.msa && loadMsaConfig()) {
            const meta = readMeta(userId);
            const recent = meta.msaCheckedAt && Date.now() - meta.msaCheckedAt < MSA_RECHECK_MS;
            const declined = meta.msaDeclinedAt && Date.now() - meta.msaDeclinedAt < MSA_DECLINE_BACKOFF_MS;
            if (!recent && !declined)
                return `${appUrl}/api/avatars/connect/msa?auto=1`;
        }
    }
    catch (e) {
        logger.warn(`afterLogin: ${e.message}`);
    }
    return appUrl;
}
function currentUser(req, secret) {
    const token = req.cookies?.access_token;
    if (!token)
        return null;
    try {
        // Avatars are low-sensitivity; accept a correctly signed access token
        // that expired recently so images render before the frontend refreshes it.
        const payload = jwt.verify(token, secret, { ignoreExpiration: true });
        if (!payload.sub || (payload.exp && payload.exp * 1000 < Date.now() - TOKEN_GRACE_MS))
            return null;
        return payload;
    }
    catch {
        return null;
    }
}
function serveAvatar(req, res, userId) {
    const meta = readMeta(userId);
    if (!meta.etag || !fs.existsSync(imagePath(userId))) {
        res.set("Cache-Control", "private, no-cache");
        return res.status(404).end();
    }
    const requestedVersion = typeof req.query?.v === "string" ? req.query.v.trim() : "";
    const versionMatches = Boolean(requestedVersion && requestedVersion === meta.etag);
    res.set(
        "Cache-Control",
        versionMatches
            ? "private, max-age=86400, stale-while-revalidate=604800"
            : "private, no-cache"
    );
    res.set("Vary", "Cookie");
    res.set("ETag", `"${meta.etag}"`);
    if (req.headers["if-none-match"] === `"${meta.etag}"`)
        return res.status(304).end();
    res.type(meta.contentType || "image/jpeg");
    fs.createReadStream(imagePath(userId)).pipe(res);
}
function startMsa(req, res, user, appUrl) {
    const cfg = loadMsaConfig();
    if (!cfg)
        return res.redirect(appUrl);
    const now = Date.now();
    for (const [key, value] of pending)
        if (value.expires < now)
            pending.delete(key);
    const auto = req.query.auto === "1";
    const meta = readMeta(user.sub);
    const silent = auto && meta.msaConsented === true;
    const state = crypto.randomBytes(16).toString("hex");
    pending.set(state, { userId: user.sub, silent, expires: now + 10 * 60 * 1000 });
    const params = new URLSearchParams({
        client_id: cfg.clientId,
        response_type: "code",
        response_mode: "query",
        redirect_uri: cfg.redirectUri,
        scope: "User.Read",
        state,
    });
    if (user.email)
        params.set("login_hint", user.email);
    if (silent)
        params.set("prompt", "none");
    res.redirect(`${MSA_AUTHORITY}/authorize?${params}`);
}
async function finishMsa(req, res, appUrl) {
    const state = String(req.query.state || "");
    const attempt = pending.get(state);
    pending.delete(state);
    if (!attempt || attempt.expires < Date.now())
        return res.redirect(appUrl);
    const userId = attempt.userId;
    try {
        if (req.query.error) {
            const error = String(req.query.error);
            if (error === "access_denied")
                writeMeta(userId, { msaDeclinedAt: Date.now() });
            else if (attempt.silent)
                writeMeta(userId, { msaConsented: false });
            logger.warn(`MSA avatar for ${userId}: ${error} ${req.query.error_description || ""}`);
            return res.redirect(appUrl);
        }
        const cfg = loadMsaConfig();
        const tokenRes = await fetch(`${MSA_AUTHORITY}/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: cfg.clientId,
                client_secret: cfg.clientSecret,
                grant_type: "authorization_code",
                code: String(req.query.code || ""),
                redirect_uri: cfg.redirectUri,
                scope: "User.Read",
            }).toString(),
            signal: AbortSignal.timeout(8000),
        });
        const token = await tokenRes.json();
        if (!token.access_token)
            throw new Error(`token exchange failed: ${token.error || tokenRes.status}`);
        const headers = { Authorization: `Bearer ${token.access_token}` };
        const image = (await download("https://graph.microsoft.com/v1.0/me/photos/240x240/$value", headers)) ||
            (await download("https://graph.microsoft.com/v1.0/me/photo/$value", headers));
        writeMeta(userId, { msaConsented: true, msaCheckedAt: Date.now(), msaDeclinedAt: undefined });
        if (image)
            saveImage(userId, image, "msa");
        else
            logger.log(`MSA account of user ${userId} has no profile photo`);
    }
    catch (e) {
        logger.warn(`MSA avatar for ${userId}: ${e.message}`);
    }
    res.redirect(appUrl);
}
function mount(app, config) {
    app.use("/api/avatars", (req, res, next) => {
        if (req.method !== "GET")
            return next();
        const appUrl = config.get("general.appUrl");
        const user = currentUser(req, config.get("internal.jwtSecret"));
        const route = req.path.replace(/^\/+|\/+$/g, "");
        if (route === "callback/msa")
            return void finishMsa(req, res, appUrl);
        if (!user) {
            if (route === "connect/msa")
                return res.redirect(`${appUrl}/auth/signIn`);
            res.set("Cache-Control", "private, no-cache");
            return res.status(401).end();
        }
        if (route === "connect/msa")
            return startMsa(req, res, user, appUrl);
        if (route === "me")
            return serveAvatar(req, res, user.sub);
        if (USER_ID_RE.test(route))
            return serveAvatar(req, res, route);
        next();
    });
}
//# avatars.js – family relay patch
