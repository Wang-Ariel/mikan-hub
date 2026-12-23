"use strict";
// Orange Hub add-on: hardened OAuth `state` cookies for Pingvin Share.
//
// Upstream keeps ONE `oauth_<provider>_state` cookie (no path/httpOnly/secure/
// maxAge) and compares it to `?state=`. Two overlapping sign-in starts (double
// tap during a slow OIDC discovery refresh, an iOS bfcache replay) overwrite
// that single slot, so the first IdP callback fails with 403 and lands on
// Pingvin's own /error page.
//
// Here every issued state lives in its own cookie `oauth_<provider>_state_<state>`
// (value `<state>.<issuedAtBase36>.<seqBase36>`), so concurrent starts never
// overwrite each other. `seq` is a per-process monotonic counter that orders
// states issued within the same millisecond, so trimming never drops a newer one. At most MAX_PENDING unconsumed states are kept per provider (oldest are
// expired on the next start), each lives STATE_TTL_MS, and a callback state is
// accepted only when its own cookie is present, matches exactly and is fresh;
// it is consumed (cleared) immediately, so a replay is rejected. CSRF binding is
// unchanged: no cookie for that exact state -> 403.
//
// HTTP boundary: each start only sees the cookies its own request carried, and
// distinct cookie names never overwrite each other. Starts that are in flight at
// the same time therefore cannot evict each other's state; the browser may hold
// a few more than MAX_PENDING for up to STATE_TTL_MS (maxAge) until the next
// start trims them. That bound is soft by design: hard-enforcing it across
// concurrent responses would mean dropping a state that is still in use.
Object.defineProperty(exports, "__esModule", { value: true });
exports.STATE_TTL_MS = exports.MAX_PENDING = void 0;
exports.cookieOptions = cookieOptions;
exports.cookieName = cookieName;
exports.issue = issue;
exports.verifyAndConsume = verifyAndConsume;
exports.stateFailureRedirect = stateFailureRedirect;

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 5;
const STATE_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PROVIDER_RE = /^[A-Za-z0-9_-]{1,40}$/;
const REJECTED = Symbol.for("orangehub.oauthStateRejected");
let issueSeq = 0;
exports.STATE_TTL_MS = STATE_TTL_MS;
exports.MAX_PENDING = MAX_PENDING;

function cookieOptions(secure) {
    return { path: "/", httpOnly: true, secure: Boolean(secure), sameSite: "lax", maxAge: STATE_TTL_MS };
}
function cookiePrefix(provider) {
    return `oauth_${provider}_state_`;
}
function cookieName(provider, state) {
    return `${cookiePrefix(provider)}${state}`;
}
function legacyCookieName(provider) {
    return `oauth_${provider}_state`;
}
function clearOptions(secure) {
    return { path: "/", httpOnly: true, secure: Boolean(secure), sameSite: "lax" };
}
function isHttps(req) {
    if (!req)
        return false;
    if (req.secure)
        return true;
    const proto = String((req.headers && req.headers["x-forwarded-proto"]) || "").split(",")[0].trim().toLowerCase();
    return proto === "https";
}
function parseValue(value, state) {
    if (typeof value !== "string")
        return null;
    const parts = value.split(".");
    if (parts.length !== 2 && parts.length !== 3)
        return null;
    const [valueState, issuedRaw, seqRaw = "0"] = parts;
    if (!valueState || !/^[0-9a-z]+$/.test(issuedRaw) || !/^[0-9a-z]+$/.test(seqRaw))
        return null;
    const issuedAt = parseInt(issuedRaw, 36);
    const seq = parseInt(seqRaw, 36);
    if (!Number.isFinite(issuedAt) || issuedAt <= 0 || !Number.isSafeInteger(seq))
        return null;
    if (state !== undefined && valueState !== state)
        return null;
    return { state: valueState, issuedAt, seq };
}
function isFresh(entry, now) {
    return Boolean(entry) && entry.issuedAt <= now + 60 * 1000 && now - entry.issuedAt < STATE_TTL_MS;
}
// Pending (unconsumed) states for a provider, newest first; malformed/expired ones flagged.
function listPending(cookies, provider, now) {
    const prefix = cookiePrefix(provider);
    const out = [];
    for (const [name, value] of Object.entries(cookies || {})) {
        if (!name.startsWith(prefix))
            continue;
        const state = name.slice(prefix.length);
        const entry = STATE_RE.test(state) ? parseValue(value, state) : null;
        out.push({ name, entry, live: isFresh(entry, now) });
    }
    out.sort((a, b) => {
        const byTime = ((b.entry && b.entry.issuedAt) || 0) - ((a.entry && a.entry.issuedAt) || 0);
        return byTime || ((b.entry && b.entry.seq) || 0) - ((a.entry && a.entry.seq) || 0);
    });
    return out;
}
// OAuthController.auth: set this attempt's state cookie, keep the pending set bounded.
function issue(response, provider, state, secure, now = Date.now()) {
    if (!PROVIDER_RE.test(String(provider)) || !STATE_RE.test(String(state)))
        throw new Error("invalid oauth state");
    response.set("Cache-Control", "no-store");
    const request = response.req;
    const pending = listPending(request && request.cookies, provider, now);
    let kept = 0;
    for (const item of pending) {
        if (item.live && kept < MAX_PENDING - 1) {
            kept++;
            continue;
        }
        response.clearCookie(item.name, clearOptions(secure));
    }
    issueSeq = issueSeq >= Number.MAX_SAFE_INTEGER ? 1 : issueSeq + 1;
    response.cookie(cookieName(provider, state), `${state}.${now.toString(36)}.${issueSeq.toString(36)}`, cookieOptions(secure));
}
// OAuthGuard.canActivate: true only for a fresh, exactly matching, not yet consumed state.
function verifyAndConsume(request, response, provider, now = Date.now()) {
    const state = request && request.query ? request.query.state : undefined;
    const cookies = (request && request.cookies) || {};
    let ok = false;
    if (typeof state === "string" && STATE_RE.test(state) && PROVIDER_RE.test(String(provider))) {
        const name = cookieName(provider, state);
        if (Object.prototype.hasOwnProperty.call(cookies, name) && isFresh(parseValue(cookies[name], state), now)) {
            ok = true;
            if (response)
                response.clearCookie(name, clearOptions(isHttps(request)));
        }
        else if (cookies[legacyCookieName(provider)] === state) {
            // Sign-in started before this patch was deployed (single upstream slot).
            ok = true;
            if (response)
                response.clearCookie(legacyCookieName(provider), { path: "/" });
        }
    }
    if (!ok && request)
        request[REJECTED] = true;
    return ok;
}
// OAuthExceptionFilter: a rejected state (403 from OAuthGuard, no IdP `error`) goes
// back to the Orange Hub home with a hint instead of Pingvin's /error page.
function stateFailureRedirect(exception, request, appUrl) {
    if (!request || request[REJECTED] !== true)
        return null;
    if (request.query && request.query.error !== undefined)
        return null;
    const status = exception && typeof exception.getStatus === "function" ? exception.getStatus() : exception && exception.status;
    if (status !== 403)
        return null;
    return `${String(appUrl || "").replace(/\/+$/, "")}/?auth_error=oauth_state`;
}
//# oauthState.js – family relay patch
