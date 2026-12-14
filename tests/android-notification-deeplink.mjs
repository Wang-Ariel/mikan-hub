/**
 * SDK-free CI contract, parity & security regression tests for:
 *   Orange Hub "通知点击直达 · 第二批 Android App 端" (Round 4 final pure-Android closure)
 *
 * Verifies:
 *  - R4 / R3 Major 1: Genuine post-boot settlement BEFORE invoking window.__onNotificationDeepLink__
 *                     (never letting app.js's pre-boot queue hide a downstream false), positive
 *                     guest share content signal rejecting expired (share-error) & retryable
 *                     (load-error) guest pages, real sync/async Promise ack, and NO_ROUTER fallback
 *  - R4 / R3 Major 2: Per-committed-document Symbol nonce token (window[Symbol.for('__orangeHubNotifDocToken__')]),
 *                     monotonic activeMainFrameLoadId, SPA history.replaceState compatibility,
 *                     fail-closed null/off-origin guards, tightened auth-route transitions, and
 *                     URL/commit-correlated main-frame error filtering
 *  - R4 / R3 Major 3: NotificationPrefs as single authoritative source for deferred OAuth targets
 *                     (never saving auth-deferred targets in savedInstanceState, reconciling prefs
 *                     FIRST on restore, preserving pendingAwaitingAuth=true & original savedAtMs,
 *                     and full memory + prefs cleanup on OAuth cancel, expiry, and logout)
 *  - R4 / R3 Minor 1: Upgrade-safe notification ID range (>= 200_000, disjoint from v2.3.5
 *                     42_000..141_999) + dedicated notification tag ("orange_hub_notif_v2")
 *  - Preserved R3 Minor 2 (strictly idempotent 512-char canonical length fail-closed check),
 *    R1 Major 1 (HMAC-SHA256 provenance, ACTION_OPEN_NOTIFICATION_DEEPLINK gating, bounded replay
 *    cache), R1 Minor 3 (Custom Tab / ACTION_VIEW exception guard)
 *  - Redlines: parameterized ANDROID_APPLICATION_ID, signingConfigs, Orange Hub branding, version 0.1.0 (baseVersionCode=1 + ANDROID_VERSION_CODE_OFFSET)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf-8");
}

function extractConstStringSet(source, name) {
  const rx = new RegExp(`${name}\\s*=\\s*(?:new Set\\(\\[|setOf\\()([^\\]\\)]+)`);
  const m = source.match(rx);
  assert.ok(m, `Could not find allowlist ${name}`);
  const items = Array.from(m[1].matchAll(/"([^"]+)"/g)).map((x) => x[1]).sort();
  assert.ok(items.length > 0, `Empty allowlist ${name}`);
  return items;
}

/**
 * Extracts and compiles the REAL validateNotificationTarget function from family-hub/server.js.
 */
function loadRealServerValidator(serverJs) {
  const shareReMatch = serverJs.match(/const\s+SHARE_ID_RE\s*=\s*[^;]+;/);
  const artReMatch = serverJs.match(/const\s+ARTIFACT_SLUG_RE\s*=\s*[^;]+;/);
  assert.ok(shareReMatch, "Could not locate SHARE_ID_RE in family-hub/server.js");
  assert.ok(artReMatch, "Could not locate ARTIFACT_SLUG_RE in family-hub/server.js");

  const startIdx = serverJs.indexOf("const NOTIF_UUID_RE =");
  const endMarker = "function normalizeNotificationTarget(";
  const endIdx = serverJs.indexOf(endMarker, startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "Could not slice validateNotificationTarget block from family-hub/server.js");

  const snippet = [
    shareReMatch[0],
    artReMatch[0],
    serverJs.slice(startIdx, endIdx),
    "module.exports = { validateNotificationTarget };",
  ].join("\n");

  const sandbox = {
    URL,
    URLSearchParams,
    module: { exports: {} },
  };
  vm.runInNewContext(snippet, sandbox, { filename: "server-notif-validator.vm.js" });
  assert.equal(typeof sandbox.module.exports.validateNotificationTarget, "function");
  return sandbox.module.exports.validateNotificationTarget;
}

/**
 * Extracts and compiles the REAL parseSafeDeepLinkTarget function from family-hub/public/app.js.
 */
function loadRealAppParser(appJs) {
  const startIdx = appJs.indexOf("const VALID_PHOTO_FILTERS =");
  const endIdx = appJs.indexOf("function createSignInAttemptId(", startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "Could not slice parseSafeDeepLinkTarget block from family-hub/public/app.js");

  const snippet = [
    'const VALID_TABS = new Set(["store", "mine", "photos"]);',
    'const VALID_PHOTO_SUBTABS = new Set(["timeline", "explore", "albums", "shared", "trash"]);',
    'const CATEGORY_MAP = { all: 1, web: 1, pet: 1, photo: 1, doc: 1, software: 1, other: 1 };',
    'function normalizeTab(raw) { const v = String(raw || "").trim().toLowerCase(); return VALID_TABS.has(v) ? v : null; }',
    appJs.slice(startIdx, endIdx),
    "module.exports = { parseSafeDeepLinkTarget };",
  ].join("\n");

  const sandbox = {
    URL,
    URLSearchParams,
    window: { location: { origin: "https://hub.example.test" } },
    module: { exports: {} },
  };
  vm.runInNewContext(snippet, sandbox, { filename: "app-deeplink-parser.vm.js" });
  assert.equal(typeof sandbox.module.exports.parseSafeDeepLinkTarget, "function");
  return sandbox.module.exports.parseSafeDeepLinkTarget;
}

/**
 * Mirrors NotificationDeepLinkValidator.encodeUrlSearchParam from NotificationDeepLink.kt
 * after asserting the exact byte rules exist in the Kotlin source.
 */
function kotlinEncodeUrlSearchParamMirror(value) {
  const HEX = "0123456789ABCDEF";
  const bytes = Buffer.from(value, "utf-8");
  let out = "";
  for (const c of bytes) {
    if (c === 0x20) {
      out += "+";
    } else {
      const isUnreserved =
        (c >= 0x41 && c <= 0x5a) ||
        (c >= 0x61 && c <= 0x7a) ||
        (c >= 0x30 && c <= 0x39) ||
        c === 0x2a || // *
        c === 0x2d || // -
        c === 0x2e || // .
        c === 0x5f;   // _
      if (isUnreserved) {
        out += String.fromCharCode(c);
      } else {
        out += "%" + HEX[(c >>> 4) & 0x0f] + HEX[c & 0x0f];
      }
    }
  }
  return out;
}

/**
 * Extracts a Kotlin string-concatenated JS IIFE from NotificationDeepLinkDispatcher
 * and materializes it with concrete arguments so we execute the REAL Kotlin-emitted JS inside Node's vm!
 */
function extractKotlinDispatcherJs(
  deepLinkKt,
  fnName,
  {
    dispatchId = "",
    canonicalPath = "",
    docToken = "",
    cold = false,
    expectedOrigin = "https://hub.example.test",
    previousDocToken = "",
  } = {}
) {
  const fnStart = deepLinkKt.indexOf(`fun ${fnName}(`);
  assert.ok(fnStart > 0, `Could not find ${fnName} in NotificationDeepLink.kt`);
  const retStart = deepLinkKt.indexOf('return "(function(', fnStart);
  assert.ok(retStart > fnStart, `Could not find return "(function( in ${fnName}`);
  const fnEnd = deepLinkKt.indexOf("\n    }", retStart);
  assert.ok(fnEnd > retStart, `Could not find end of ${fnName}`);
  const block = deepLinkKt.slice(retStart, fnEnd);

  // Extract every quoted Kotlin string literal line in the return concatenation
  const parts = [];
  for (const m of block.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const unescaped = m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    parts.push(unescaped);
  }
  assert.ok(parts.length > 0, `No JS parts extracted from ${fnName}`);
  let js = parts.join("");
  js = js
    .replaceAll("$symKey", JSON.stringify("org.orangehub.app.notifDispatchV1"))
    .replaceAll("$docSymKey", JSON.stringify("__orangeHubNotifDocToken__"))
    .replaceAll("$quotedId", JSON.stringify(dispatchId))
    .replaceAll("$quotedTarget", JSON.stringify(canonicalPath))
    .replaceAll("$quotedDocToken", JSON.stringify(docToken))
    .replaceAll("$quotedOrigin", JSON.stringify(expectedOrigin))
    .replaceAll("$quotedPrevToken", JSON.stringify(previousDocToken))
    .replaceAll("$coldFlag", cold ? "true" : "false");
  return js;
}

function createFakeBrowserEnv({
  router = null,
  selectors = new Set(),
  sessionStorageMap = new Map(),
  pathname = "/",
  origin = "https://hub.example.test",
  href = null,
  bootObj = null,
} = {}) {
  const resolvedHref = href || `${origin}${pathname}`;
  const win = {
    __onNotificationDeepLink__: router,
    __FAMILY_HUB_BOOT__: bootObj,
    location: { pathname, origin, href: resolvedHref },
    sessionStorage: {
      getItem: (k) => (sessionStorageMap.has(k) ? sessionStorageMap.get(k) : null),
      setItem: (k, v) => sessionStorageMap.set(k, String(v)),
      removeItem: (k) => sessionStorageMap.delete(k),
    },
  };
  const doc = {
    querySelector: (sel) => {
      for (const s of sel.split(",")) {
        if (selectors.has(s.trim())) return {};
      }
      return null;
    },
  };
  return { window: win, document: doc, selectors, sessionStorageMap };
}

function stampDocToken(deepLinkKt, env, docToken) {
  const js = extractKotlinDispatcherJs(deepLinkKt, "buildStampDocTokenScript", { docToken });
  return vm.runInNewContext(js, { window: env.window, document: env.document, Symbol, Object, JSON });
}

function runHealthyProbeScript(
  deepLinkKt,
  env,
  expectedOrigin = "https://hub.example.test",
  previousDocToken = ""
) {
  const js = extractKotlinDispatcherJs(deepLinkKt, "buildHealthyHubDocumentProbeScript", {
    expectedOrigin,
    previousDocToken,
  });
  return vm.runInNewContext(js, { window: env.window, document: env.document, Symbol, Object, JSON });
}

function runDispatcherScript(deepLinkKt, env, fnName, dispatchId, canonicalPath, docToken, cold = false) {
  const js = extractKotlinDispatcherJs(deepLinkKt, fnName, { dispatchId, canonicalPath, docToken, cold });
  return vm.runInNewContext(js, { window: env.window, document: env.document, Symbol, Object, JSON, Date, Number, isFinite });
}

export function runAndroidNotificationDeepLinkChecks() {
  const serverJs = read("family-hub/server.js");
  const swJs = read("family-hub/public/family-sw.js");
  const appJs = read("family-hub/public/app.js");

  const deepLinkKt = read("android/app/src/main/java/org/orangehub/app/NotificationDeepLink.kt");
  const prefsKt = read("android/app/src/main/java/org/orangehub/app/NotificationPrefs.kt");
  const helperKt = read("android/app/src/main/java/org/orangehub/app/NotificationHelper.kt");
  const pushSvcKt = read("android/app/src/main/java/org/orangehub/app/NotificationPushService.kt");
  const pollWorkerKt = read("android/app/src/main/java/org/orangehub/app/NotificationPollWorker.kt");
  const mainKt = read("android/app/src/main/java/org/orangehub/app/MainActivity.kt");
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  const gradle = read("android/app/build.gradle.kts");
  const stringsXml = read("android/app/src/main/res/values/strings.xml");
  const unitTestKt = read("android/app/src/test/java/org/orangehub/app/NotificationDeepLinkTest.kt");

  // 1. Pure-Kotlin validator with zero Android framework dependency
  assert.ok(
    !/^\s*import\s+android\./m.test(deepLinkKt),
    "NotificationDeepLink.kt must have zero android.* imports so it stays pure-JVM JUnit-testable"
  );
  assert.ok(
    !/^\s*import\s+android\./m.test(unitTestKt),
    "NotificationDeepLinkTest.kt must have zero android.* imports"
  );

  // 2. 100% Web Batch 1 validator allowlist parity
  assert.deepEqual(
    extractConstStringSet(deepLinkKt, "ALLOWED_TABS"),
    extractConstStringSet(serverJs, "NOTIF_ALLOWED_TABS"),
    "Android ALLOWED_TABS must match server.js NOTIF_ALLOWED_TABS"
  );
  assert.deepEqual(
    extractConstStringSet(deepLinkKt, "ALLOWED_CATS"),
    extractConstStringSet(serverJs, "NOTIF_ALLOWED_CATS"),
    "Android ALLOWED_CATS must match server.js NOTIF_ALLOWED_CATS"
  );
  assert.deepEqual(
    extractConstStringSet(deepLinkKt, "ALLOWED_MINE_FILTERS"),
    extractConstStringSet(serverJs, "NOTIF_ALLOWED_MINE_FILTERS"),
    "Android ALLOWED_MINE_FILTERS must match server.js NOTIF_ALLOWED_MINE_FILTERS"
  );
  assert.deepEqual(
    extractConstStringSet(deepLinkKt, "ALLOWED_PHOTO_SUBTABS"),
    extractConstStringSet(serverJs, "NOTIF_ALLOWED_PHOTO_SUBTABS"),
    "Android ALLOWED_PHOTO_SUBTABS must match server.js NOTIF_ALLOWED_PHOTO_SUBTABS"
  );
  assert.deepEqual(
    extractConstStringSet(deepLinkKt, "ALLOWED_PHOTO_FILTERS"),
    extractConstStringSet(serverJs, "NOTIF_ALLOWED_PHOTO_FILTERS"),
    "Android ALLOWED_PHOTO_FILTERS must match server.js NOTIF_ALLOWED_PHOTO_FILTERS"
  );
  assert.deepEqual(
    extractConstStringSet(deepLinkKt, "ALLOWED_TABS"),
    extractConstStringSet(swJs, "SW_ALLOWED_TABS"),
    "Android ALLOWED_TABS must match family-sw.js SW_ALLOWED_TABS"
  );

  // 3. [R3 Minor 2] Strictly idempotent 512-char canonical length policy verified live against
  //    BOTH family-hub/server.js AND family-hub/public/app.js
  const maxRawMatch = deepLinkKt.match(/MAX_RAW_TARGET_LENGTH\s*=\s*(\d+)/);
  assert.ok(
    maxRawMatch && Number(maxRawMatch[1]) > 0 && Number(maxRawMatch[1]) <= 2048,
    "NotificationDeepLinkValidator must enforce MAX_RAW_TARGET_LENGTH <= 2048"
  );
  assert.ok(
    deepLinkKt.includes("MAX_TARGET_LENGTH = 512") &&
      deepLinkKt.includes("if (canonicalPath.length > MAX_TARGET_LENGTH)") &&
      deepLinkKt.includes('return failClosed("canonical_target_too_long")') &&
      deepLinkKt.includes("if (relativeInput.length > MAX_TARGET_LENGTH)"),
    "NotificationDeepLinkValidator must enforce 512-char limit on BOTH relative input and canonical encoded output"
  );
  assert.ok(
    deepLinkKt.includes("if (c == 0x20)") &&
      deepLinkKt.includes("sb.append('+')") &&
      deepLinkKt.includes("c == '*'.code || c == '-'.code || c == '.'.code || c == '_'.code"),
    "NotificationDeepLinkValidator.encodeUrlSearchParam must match WHATWG URLSearchParams (' '->'+', '* - . _' unreserved, '~'->'%7E')"
  );

  const realServerValidate = loadRealServerValidator(serverJs);
  const realAppParse = loadRealAppParser(appJs);
  const sampleUuid = "12345678-1234-1234-1234-123456789abc";

  // Helper modeling Android's idempotent canonical-512 policy on top of WHATWG URLSearchParams
  function androidCanonicalPolicy(raw) {
    const srv = realServerValidate(raw);
    if (!srv.ok || srv.target.length > 512) return "/";
    return srv.target;
  }

  // Fixture A: 358-char ASCII photo-search with spaces -> canonical 358 (<= 512) -> ACCEPTED & idempotent across server.js & app.js
  const asciiCity = "New York Central Park " + "East Side ".repeat(8) + "NY1234";
  const asciiQ = "summer family beach trip 2026 " + "a b ".repeat(20) + "a bcdefghi";
  const ascii358 = `/#tab=photos&sub=explore&pf=favorites&cat=photo&person=${sampleUuid}&from=2026-01-01&to=2026-12-31&city=${asciiCity}&q=${asciiQ}`;
  assert.equal(ascii358.length, 358);
  const srvAscii358 = realServerValidate(ascii358);
  assert.equal(srvAscii358.ok, true);
  assert.equal(srvAscii358.target.length, 358);
  const appAscii358 = realAppParse(srvAscii358.target);
  assert.ok(appAscii358 && appAscii358.canonicalTarget === srvAscii358.target, "app.js must accept & round-trip 358-char ASCII target");
  assert.equal(androidCanonicalPolicy(androidCanonicalPolicy(ascii358)), androidCanonicalPolicy(ascii358));

  // Fixture B: 87-char raw CJK photo-search (60 CJK chars) -> 567 canonical chars (> 512):
  // app.js REJECTS the 567-char canonical string, and Android fails closed to "/" on first pass (idempotent!)
  const cjk87 = "/#tab=photos&sub=explore&q=" + "北".repeat(60);
  assert.equal(cjk87.length, 87);
  const srvCjk87 = realServerValidate(cjk87);
  assert.equal(srvCjk87.ok, true);
  assert.equal(srvCjk87.target.length, 567);
  assert.equal(realAppParse(srvCjk87.target), null, "app.js rejects 567-char expanded CJK target (>512)");
  assert.equal(realServerValidate(srvCjk87.target).ok, false, "server.js itself rejects re-normalizing 567-char expanded target");
  assert.equal(androidCanonicalPolicy(cjk87), "/", "Android canonical-512 policy must fail closed to '/' on 567-char expansion");
  assert.equal(androidCanonicalPolicy(androidCanonicalPolicy(cjk87)), "/");

  // Fixture C: 40-char CJK photo-search -> 387 canonical chars (<= 512) -> ACCEPTED & idempotent across server.js & app.js
  const cjk40 = "/#tab=photos&sub=explore&q=" + "京".repeat(40);
  const srvCjk40 = realServerValidate(cjk40);
  assert.equal(srvCjk40.ok, true);
  assert.equal(srvCjk40.target.length, 387);
  const appCjk40 = realAppParse(srvCjk40.target);
  assert.ok(appCjk40 && appCjk40.canonicalTarget === srvCjk40.target, "app.js must accept & round-trip 40-char CJK target");
  assert.equal(androidCanonicalPolicy(androidCanonicalPolicy(cjk40)), srvCjk40.target);

  // Fixture D: Exact 512-char canonical vs 513-char canonical (both ASCII and CJK-expanded)
  const cjkExact512 = "/#tab=photos&sub=explore&q=" + "汉".repeat(53) + "a".repeat(8);
  const srvCjk512 = realServerValidate(cjkExact512);
  assert.equal(srvCjk512.ok, true);
  assert.equal(srvCjk512.target.length, 512);
  assert.equal(realAppParse(srvCjk512.target)?.canonicalTarget, srvCjk512.target);
  assert.equal(androidCanonicalPolicy(cjkExact512), srvCjk512.target);

  const cjkOver513 = "/#tab=photos&sub=explore&q=" + "汉".repeat(53) + "a".repeat(9);
  const srvCjk513 = realServerValidate(cjkOver513);
  assert.equal(srvCjk513.target.length, 513);
  assert.equal(realAppParse(srvCjk513.target), null);
  assert.equal(androidCanonicalPolicy(cjkOver513), "/");

  // Byte-for-byte Kotlin vs JS URLSearchParams parity
  assert.equal(
    kotlinEncodeUrlSearchParamMirror("New York *~!'()_-./?&=+中文"),
    new URLSearchParams({ k: "New York *~!'()_-./?&=+中文" }).toString().slice(2),
    "Kotlin encodeUrlSearchParam must match JS URLSearchParams byte-for-byte"
  );

  // Security validation invariants in NotificationDeepLink.kt
  const requiredValidatorChecks = [
    'SHARE_ID_RE = Regex("^[A-Za-z0-9_-]{3,50}$")',
    'ARTIFACT_SLUG_RE = Regex("^[a-z0-9][a-z0-9._-]{0,79}$")',
    'ENCODED_UNSAFE_RE = Regex("%(?:00|0a|0d|5c)"',
    'SCHEME_RE = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")',
    "javascript|vbscript|data|file|blob|content|intent|about",
    "ch.code in 0x00..0x1F || ch.code == 0x7F",
    "uri.isOpaque",
    "uri.rawUserInfo != null",
    "effectivePort != base.effectivePort",
    'trimmed.startsWith("//")',
    "trimmed.contains('\\\\')",
    "CodingErrorAction.REPORT",
    'it == "." || it == ".."',
    'DEFAULT_FALLBACK_PATH = "/"',
  ];
  for (const needle of requiredValidatorChecks) {
    assert.ok(deepLinkKt.includes(needle), `Missing validator security invariant: ${needle}`);
  }

  // 4. Server JSON payload alignment for SSE & Poll
  assert.ok(serverJs.includes("url: safeTarget") && serverJs.includes("target: safeTarget"));
  assert.ok(deepLinkKt.includes('arrayOf("target", "targetUrl", "url", "deepLink")'));
  assert.ok(pushSvcKt.includes("NotificationDeepLinkValidator.extractTargetFromPayload(obj)"));
  assert.ok(pollWorkerKt.includes("NotificationDeepLinkValidator.extractTargetFromPayload(ev)"));

  // 5. [Preserved R1 Major 1] HMAC-SHA256 provenance verification, strict action gating & bounded replay cache
  assert.ok(
    deepLinkKt.includes('HMAC_ALGORITHM = "HmacSHA256"') &&
      deepLinkKt.includes("KEY_LENGTH_BYTES = 32") &&
      deepLinkKt.includes("MessageDigest.isEqual(expectedBytes, providedBytes)") &&
      deepLinkKt.includes("SecureRandom")
  );
  assert.ok(prefsKt.includes("fun getOrCreateDeepLinkHmacKey(") && prefsKt.includes("Context.MODE_PRIVATE"));
  assert.ok(
    helperKt.includes("NotificationIntentSigner.sign(") &&
      helperKt.includes("putExtra(EXTRA_NOTIFICATION_MAC, macHex)") &&
      helperKt.includes("action = ACTION_OPEN_NOTIFICATION_DEEPLINK")
  );
  assert.ok(
    mainKt.includes("return intent.action == NotificationHelper.ACTION_OPEN_NOTIFICATION_DEEPLINK") &&
      !mainKt.includes("intent.hasExtra(NotificationHelper.EXTRA_NOTIFICATION_TARGET)")
  );
  assert.ok(
    deepLinkKt.includes("MAX_REPLAY_TOKEN_LENGTH = 64") &&
      deepLinkKt.includes("DEFAULT_MAX_CONSUMED_TOKENS = 32") &&
      deepLinkKt.includes("DEFAULT_MAX_CONSUMED_TOKENS_BYTES = 2048")
  );

  // 6. [R4 / R3 Minor 1] Upgrade-safe notification ID range (>= 200_000) + dedicated NOTIFICATION_TAG
  assert.ok(
    prefsKt.includes("fun allocateNotificationPostingId(") &&
      prefsKt.includes("NotificationDeepLinkIds.nextPostingId(prev)"),
    "NotificationPrefs must persist monotonic positive 31-bit posting IDs via allocateNotificationPostingId"
  );
  assert.ok(
    deepLinkKt.includes("POSTING_ID_MIN = 200_000") &&
      deepLinkKt.includes('NOTIFICATION_TAG = "orange_hub_notif_v2"') &&
      deepLinkKt.includes("POSTING_ID_MAX = Int.MAX_VALUE - 1") &&
      deepLinkKt.includes("fun nextPostingId(previous: Int): Int") &&
      deepLinkKt.includes("$NOTIFICATION_URI_SCHEME://$NOTIFICATION_URI_HOST/post/$postingId") &&
      !deepLinkKt.includes("% EVENT_ID_SPAN"),
    "NotificationDeepLinkIds must use POSTING_ID_MIN=200_000 (disjoint from v2.3.5 42000..141999) and dedicated NOTIFICATION_TAG"
  );
  assert.ok(
    helperKt.includes("NotificationDeepLinkIds.allocateIdentity(eventId)") &&
      helperKt.includes("NotificationPrefs.allocateNotificationPostingId(ctx)") &&
      helperKt.includes("const val NOTIFICATION_TAG = NotificationDeepLinkIds.NOTIFICATION_TAG") &&
      helperKt.includes("NotificationManagerCompat.from(ctx).notify(identity.notificationTag, identity.notificationId, notification)") &&
      helperKt.includes("data = Uri.parse(identity.eventUri)") &&
      helperKt.includes("postingId = identity.postingId") &&
      helperKt.includes("PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE") &&
      !/PendingIntent\.getActivity\(\s*ctx\s*,\s*0\s*,/.test(helperKt),
    "NotificationHelper must allocate unique >=200_000 posting IDs and notify with dedicated NOTIFICATION_TAG"
  );
  assert.ok(!pushSvcKt.includes("else System.currentTimeMillis()"));

  // 7. [R4 / R3 Major 1] Genuine post-boot settlement + positive guest share content signal + async Promise ack
  assert.ok(appJs.includes("window.__onNotificationDeepLink__ = function"));
  assert.ok(
    deepLinkKt.includes('DOC_TOKEN_SYMBOL = "__orangeHubNotifDocToken__"') &&
      deepLinkKt.includes("fun buildStampDocTokenScript(") &&
      deepLinkKt.includes("isBootSettled") &&
      deepLinkKt.includes("hasBootLoader") &&
      deepLinkKt.includes("isPublicShareContentReady") &&
      deepLinkKt.includes("hasShareCardContent") &&
      deepLinkKt.includes("hasShareLoadError") &&
      deepLinkKt.includes("hasShareTerminalError") &&
      deepLinkKt.includes("NotificationJsDispatchStatus.PENDING") &&
      deepLinkKt.includes("NotificationJsDispatchStatus.REJECTED") &&
      deepLinkKt.includes("NotificationJsCallbackAction.CONTINUE_POLLING") &&
      deepLinkKt.includes("NotificationJsCallbackAction.KEEP_PENDING_ON_REJECTED") &&
      deepLinkKt.includes("MAX_NO_ROUTER_FALLBACK_ATTEMPTS = 1") &&
      deepLinkKt.includes("fun buildPollDispatchScript("),
    "NotificationDeepLink.kt must enforce doc-token stamping, genuine post-boot settlement, positive guest share content signal, and async Promise polling"
  );
  assert.ok(
    mainKt.includes("NotificationDeepLinkDispatcher.buildStampDocTokenScript(docToken)") &&
      mainKt.includes("expectedDocToken = ticket.expectedDocToken") &&
      mainKt.includes("scheduleNotificationDispatchPoll(") &&
      mainKt.includes("NotificationDeepLinkDispatcher.buildPollDispatchScript(") &&
      mainKt.includes("cancelPendingNotificationPoll()"),
    "MainActivity.kt must stamp committedDocToken on trusted commit and bind dispatch/poll scripts to expectedDocToken"
  );

  // Live VM execution tests of the REAL Kotlin-emitted stamp, dispatch & poll JS scripts!
  const DOC1 = "d1_1_tokA";
  const DOC2 = "d2_2_tokB";

  // (a0) Unstamped or mismatched doc token (e.g. reload of exact same URL!) -> 'stale'
  {
    const env = createFakeBrowserEnv({ router: () => true, selectors: new Set([".topbar", ".topbar .nav-tabs"]) });
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d0", "/s/abc123", DOC1, false), "stale");
    assert.equal(stampDocToken(deepLinkKt, env, DOC2), "ok");
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d0", "/s/abc123", DOC1, false), "stale");
  }
  // (a) Missing router on stamped doc -> 'no_router'
  {
    const env = createFakeBrowserEnv({ router: null });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d1", "/s/abc123", DOC1, false), "no_router");
  }
  // (b) Sync true with authenticated .topbar .nav-tabs -> 'accepted'
  {
    const env = createFakeBrowserEnv({ router: () => true, selectors: new Set([".topbar", ".topbar .nav-tabs"]) });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d2", "/s/abc123", DOC1, false), "accepted");
  }
  // (c) Sync false -> 'rejected' (NEVER 'accepted'!)
  {
    const env = createFakeBrowserEnv({ router: () => false, selectors: new Set([".topbar", ".topbar .nav-tabs"]) });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d3", "/s/abc123", DOC1, false), "rejected");
  }
  // (d) Sync accepted object { ok: true } -> 'accepted'
  {
    const env = createFakeBrowserEnv({ router: () => ({ ok: true }), selectors: new Set([".topbar", ".topbar .user-chip"]) });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d4", "/s/abc123", DOC1, false), "accepted");
  }
  // (e) Sync throw -> 'error'
  {
    const env = createFakeBrowserEnv({
      router: () => {
        throw new Error("router crash");
      },
      selectors: new Set([".topbar", ".topbar .nav-tabs"]),
    });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d5", "/s/abc123", DOC1, false), "error");
  }
  // (f) CRITICAL R4 FIX (R3 Major 1): Pre-boot queue simulation faithful to family-hub/public/app.js!
  //     While #app has .boot-loader (state.booted === false), calling window.__onNotificationDeepLink__
  //     would push to pendingBootNavQueue and return true, hiding a later false!
  //     Verify our dispatcher WAITS until boot settles WITHOUT calling __onNotificationDeepLink__!
  {
    let booted = false;
    let preBootQueueCalls = 0;
    let postBootDirectCalls = 0;
    const env = createFakeBrowserEnv({
      router: () => {
        if (!booted) {
          preBootQueueCalls += 1;
          return true; // app.js's exact pre-boot short-circuit!
        }
        postBootDirectCalls += 1;
        return false; // real downstream failure (e.g. 404/403/invalid share)!
      },
      selectors: new Set([".boot-loader", "#app .boot-loader"]),
    });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d_preboot", "/s/missing_404", DOC1, false), "awaiting_boot");
    assert.equal(preBootQueueCalls, 0, "MUST NOT invoke __onNotificationDeepLink__ while .boot-loader is still shown!");
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", "d_preboot", "/s/missing_404", DOC1, false), "awaiting_boot");
    assert.equal(preBootQueueCalls, 0, "MUST NOT invoke __onNotificationDeepLink__ on poll before boot settles!");

    // Now app.js finishes bootstrap(): removes .boot-loader, sets booted = true, renders authenticated shell
    booted = true;
    env.selectors.delete(".boot-loader");
    env.selectors.delete("#app .boot-loader");
    env.selectors.add(".topbar");
    env.selectors.add(".topbar .nav-tabs");

    assert.equal(
      runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", "d_preboot", "/s/missing_404", DOC1, false),
      "rejected",
      "Once boot settles, direct router invocation must surface genuine false as 'rejected' (NEVER false 'accepted'!)"
    );
    assert.equal(preBootQueueCalls, 0);
    assert.equal(postBootDirectCalls, 1);
  }
  // (f2) Pre-boot waiting -> boot settles to auth gate -> 'accepted_unauthenticated' without calling router
  {
    let calls = 0;
    const env = createFakeBrowserEnv({
      router: () => {
        calls += 1;
        return true;
      },
      selectors: new Set([".boot-loader"]),
    });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildDispatchScript", "d6", "/s/abc123", DOC1, false), "awaiting_boot");
    env.selectors.delete(".boot-loader");
    env.selectors.add('[data-action="android-oauth"]');
    assert.equal(
      runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", "d6", "/s/abc123", DOC1, false),
      "accepted_unauthenticated"
    );
    assert.equal(calls, 0);
    assert.equal(runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", "d6", "/s/abc123", DOC1, false), "stale");
  }
  // (f3) CRITICAL R5 FIX (R4-Major-3): Eliminate unrelated sessionStorage & guest-share-error short-circuits!
  {
    // Case 1: During boot (.boot-loader) WITH matching sessionStorage -> MUST return 'awaiting_boot' (0 router calls, NEVER 'accepted_unauthenticated'!)
    let bootCalls = 0;
    const envBootStorage = createFakeBrowserEnv({
      router: () => {
        bootCalls += 1;
        return true;
      },
      selectors: new Set([".boot-loader", "#app .boot-loader"]),
      sessionStorageMap: new Map([
        [
          "family_hub_pending_deeplink_v1",
          JSON.stringify({ target: "/#tab=photos", attemptId: "old-1", expiresAt: Date.now() + 300_000 }),
        ],
      ]),
    });
    stampDocToken(deepLinkKt, envBootStorage, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envBootStorage, "buildDispatchScript", "r5_boot_ss", "/#tab=photos", DOC1, false),
      "awaiting_boot",
      "During boot with matching sessionStorage must return 'awaiting_boot', NOT 'accepted_unauthenticated'"
    );
    assert.equal(bootCalls, 0);
    assert.equal(
      runDispatcherScript(deepLinkKt, envBootStorage, "buildPollDispatchScript", "r5_boot_ss", "/#tab=photos", DOC1, false),
      "awaiting_boot",
      "Poll during boot with matching sessionStorage must stay 'awaiting_boot'"
    );
    assert.equal(bootCalls, 0);

    // Case 2: Authenticated shell WITH expired/stale matching sessionStorage -> MUST invoke window.__onNotificationDeepLink__ and return 'accepted'!
    let authedCalls = 0;
    const envAuthedStaleStorage = createFakeBrowserEnv({
      router: (t) => {
        authedCalls += 1;
        return t === "/#tab=photos";
      },
      selectors: new Set([".topbar", ".topbar .nav-tabs"]),
      sessionStorageMap: new Map([
        [
          "family_hub_pending_deeplink_v1",
          JSON.stringify({ target: "/#tab=photos", attemptId: "expired-1", expiresAt: 1 }),
        ],
      ]),
    });
    stampDocToken(deepLinkKt, envAuthedStaleStorage, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envAuthedStaleStorage, "buildDispatchScript", "r5_auth_ss", "/#tab=photos", DOC1, false),
      "accepted",
      "Authenticated shell with expired/stale matching sessionStorage MUST invoke router and return 'accepted'"
    );
    assert.equal(authedCalls, 1);

    // Case 3: Expired / retryable guest-share page (/s/expired) + warm tap for /#tab=photos (or /s/new_ok) ->
    //         MUST invoke router and NOT short-circuit as 'rejected'/'error' on old share error card!
    for (const errCase of [
      {
        name: "expired share-error card",
        selectors: new Set([".topbar", '.gate-card[data-state="share-error"]']),
      },
      {
        name: "retryable load-error card",
        selectors: new Set([".topbar", '.gate-card[data-state="load-error"]', '[data-action="retry-single-share"]']),
      },
    ]) {
      let routedTargets = [];
      const envGuestErr = createFakeBrowserEnv({
        router: (t) => {
          routedTargets.push(t);
          return true;
        },
        selectors: new Set(errCase.selectors),
        pathname: "/s/expired",
        bootObj: { mode: "share", shareId: "expired" },
      });
      stampDocToken(deepLinkKt, envGuestErr, DOC1);
      assert.equal(
        runDispatcherScript(deepLinkKt, envGuestErr, "buildDispatchScript", `r5_guest_${errCase.name}`, "/#tab=photos", DOC1, false),
        "accepted",
        `Warm tap for /#tab=photos on ${errCase.name} (/s/expired) must invoke router, NOT short-circuit`
      );
      assert.deepEqual(routedTargets, ["/#tab=photos"]);

      assert.equal(
        runDispatcherScript(deepLinkKt, envGuestErr, "buildDispatchScript", `r5_guest_new_${errCase.name}`, "/s/new_ok", DOC1, false),
        "accepted",
        `Warm tap for /s/new_ok on ${errCase.name} (/s/expired) must invoke router, NOT short-circuit`
      );
      assert.deepEqual(routedTargets, ["/#tab=photos", "/s/new_ok"]);
    }

    // Case 4: Live VM check of buildHealthyHubDocumentProbeScript (R4-Major-2 + R5 same-URL previousDocToken guard)
    const envHealthyRouter = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set(["#app", ".topbar"]),
    });
    assert.equal(runHealthyProbeScript(deepLinkKt, envHealthyRouter), "healthy");
    // Same-URL reload where old document still carries previousDocToken -> MUST return 'previous_document'!
    stampDocToken(deepLinkKt, envHealthyRouter, "d1_1_old");
    assert.equal(
      runHealthyProbeScript(deepLinkKt, envHealthyRouter, undefined, "d1_1_old"),
      "previous_document",
      "Health probe MUST reject the previous document when window still holds previousDocToken"
    );
    // Replacement document has no old token -> returns 'healthy'!
    const envReplacementDoc = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set(["#app", ".topbar"]),
    });
    assert.equal(
      runHealthyProbeScript(deepLinkKt, envReplacementDoc, undefined, "d1_1_old"),
      "healthy",
      "Replacement document without previousDocToken must return 'healthy'"
    );

    // Case 5 (R5 Minor 1): Booting document with .boot-loader and NO router installed yet -> 'awaiting_boot' (NOT 'no_router'!)
    const envBootNoRouter = createFakeBrowserEnv({
      router: null,
      selectors: new Set(["#app .boot-loader", ".boot-loader"]),
    });
    stampDocToken(deepLinkKt, envBootNoRouter, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envBootNoRouter, "buildDispatchScript", "r5_boot_no_router", "/#tab=photos", DOC1, false),
      "awaiting_boot",
      "Booting document without router installed yet must return 'awaiting_boot', NOT 'no_router'"
    );

    // Case 6 (R5 Major 2): Production guest-share router branch (stashes fresh pending record + returns false):
    //         warm taps for /#tab=photos, /s/other, AND /s/expired on a settled guest share page MUST return 'accepted_unauthenticated'!
    for (const guestTapTarget of ["/#tab=photos", "/s/other_share", "/s/expired"]) {
      let guestRouterCalls = 0;
      const ss = new Map();
      const envGuestProd = createFakeBrowserEnv({
        router: (t) => {
          guestRouterCalls += 1;
          ss.set(
            "family_hub_pending_deeplink_v1",
            JSON.stringify({
              target: t,
              attemptId: `att-fresh-${guestRouterCalls}`,
              started: false,
              androidOAuth: false,
              expiresAt: Date.now() + 600_000,
            })
          );
          return false; // exact behavior of family-hub/public/app.js:715-722!
        },
        selectors: new Set([".topbar", '.gate-card[data-state="share-error"]']),
        sessionStorageMap: ss,
        pathname: "/s/expired",
        bootObj: { mode: "share", shareId: "expired" },
      });
      stampDocToken(deepLinkKt, envGuestProd, DOC1);
      assert.equal(
        runDispatcherScript(deepLinkKt, envGuestProd, "buildDispatchScript", `r5_guest_prod_${guestTapTarget}`, guestTapTarget, DOC1, false),
        "accepted_unauthenticated",
        `Production guest router stashing pending deferral for ${guestTapTarget} must return 'accepted_unauthenticated'`
      );
      assert.equal(guestRouterCalls, 1, `Warm tap for ${guestTapTarget} must invoke production guest router`);
    }

    // Authenticated shell with stale storage where router returns false MUST still return 'rejected' (NOT 'accepted_unauthenticated'!)
    {
      const envAuthedFalse = createFakeBrowserEnv({
        router: () => false,
        selectors: new Set([".topbar", ".topbar .nav-tabs"]),
        sessionStorageMap: new Map([
          [
            "family_hub_pending_deeplink_v1",
            JSON.stringify({ target: "/#tab=photos", attemptId: "stale-authed", expiresAt: Date.now() + 600_000 }),
          ],
        ]),
      });
      stampDocToken(deepLinkKt, envAuthedFalse, DOC1);
      assert.equal(
        runDispatcherScript(deepLinkKt, envAuthedFalse, "buildDispatchScript", "r5_authed_false", "/#tab=photos", DOC1, false),
        "rejected",
        "Authenticated shell returning false must NEVER be misclassified as accepted_unauthenticated"
      );
    }

    const envHealthyBoot = createFakeBrowserEnv({
      router: null,
      selectors: new Set(["#app", "#app .boot-loader"]),
      bootObj: { mode: "hub" },
    });
    assert.equal(runHealthyProbeScript(deepLinkKt, envHealthyBoot), "healthy");

    const envChromeError = createFakeBrowserEnv({
      router: () => true,
      origin: "null",
      href: "chrome-error://chromewebdata/",
      selectors: new Set(["#app", ".topbar"]),
    });
    assert.equal(runHealthyProbeScript(deepLinkKt, envChromeError), "unhealthy");

    const envOffOrigin = createFakeBrowserEnv({
      router: () => true,
      origin: "https://evil.example",
      href: "https://evil.example/",
      selectors: new Set(["#app", ".topbar"]),
    });
    assert.equal(runHealthyProbeScript(deepLinkKt, envOffOrigin), "unhealthy");

    const envHttp502Page = createFakeBrowserEnv({
      router: null,
      bootObj: null,
      selectors: new Set(),
    });
    assert.equal(runHealthyProbeScript(deepLinkKt, envHttp502Page), "unhealthy");
  }
  // (g) Async thenable resolving true vs false vs rejecting -> 'pending' then exact settled outcome,
  //     AND reloading window (clearing/changing DOC1) makes poll return 'stale'!
  for (const tc of [
    { name: "resolve(true)", settle: (ok) => ok(true), expected: "accepted" },
    { name: "resolve({accepted:true})", settle: (ok) => ok({ accepted: true }), expected: "accepted" },
    { name: "resolve(false)", settle: (ok) => ok(false), expected: "rejected" },
    { name: "reject(err)", settle: (_ok, fail) => fail(new Error("boom")), expected: "error" },
  ]) {
    let onOk = null;
    let onFail = null;
    const env = createFakeBrowserEnv({
      router: () => ({
        then(ok, fail) {
          onOk = ok;
          onFail = fail;
        },
      }),
      selectors: new Set([".topbar", ".topbar .nav-tabs"]),
    });
    stampDocToken(deepLinkKt, env, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, env, "buildDispatchScript", `d_${tc.name}`, "/s/abc123", DOC1, false),
      "pending",
      `Async ${tc.name} must return 'pending' before settlement`
    );
    // Simulate same-document SPA history.replaceState: pathname changes, DOC1 stays intact on window!
    env.window.location.pathname = "/";
    assert.equal(
      runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", `d_${tc.name}`, "/s/abc123", DOC1, false),
      "pending",
      `Async ${tc.name} must remain 'pending' across SPA history.replaceState`
    );
    tc.settle(onOk, onFail);
    assert.equal(
      runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", `d_${tc.name}`, "/s/abc123", DOC1, false),
      tc.expected,
      `Async ${tc.name} must settle to ${tc.expected}`
    );
  }
  // (h) CRITICAL R4 FIX (R3 Major 1): Cold-start guest public share (/s/<id>) positive content signal
  //     vs expired (share-error) vs retryable (load-error) vs loading (.boot-loader) vs bare .topbar!
  {
    const envAuth = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set(['[data-action="android-oauth"]']),
    });
    stampDocToken(deepLinkKt, envAuth, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envAuth, "buildDispatchScript", "c1", "/s/priv", DOC1, true),
      "accepted_unauthenticated"
    );

    const envErr = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set(['[data-action="retry-bootstrap"]']),
    });
    stampDocToken(deepLinkKt, envErr, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, envErr, "buildDispatchScript", "c2", "/s/priv", DOC1, true), "error");

    // Guest share EXPIRED (410) / NOT FOUND (404): has guest .topbar AND .gate-card[data-state="share-error"] -> 'rejected' (NEVER 'accepted'!)
    const envGuestExpired = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set([".topbar", '.gate-card[data-state="share-error"]']),
      pathname: "/s/expired_410",
      bootObj: { mode: "share", shareId: "expired_410" },
    });
    stampDocToken(deepLinkKt, envGuestExpired, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envGuestExpired, "buildDispatchScript", "c_exp", "/s/expired_410", DOC1, true),
      "rejected",
      "Expired guest share with .topbar + share-error gate MUST return 'rejected', NEVER 'accepted'"
    );

    // Guest share RETRYABLE ERROR (500): has guest .topbar AND .gate-card[data-state="load-error"] -> 'error' (NEVER 'accepted'!)
    const envGuestRetryErr = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set([".topbar", '.gate-card[data-state="load-error"]', '[data-action="retry-single-share"]']),
      pathname: "/s/err_500",
      bootObj: { mode: "share", shareId: "err_500" },
    });
    stampDocToken(deepLinkKt, envGuestRetryErr, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envGuestRetryErr, "buildDispatchScript", "c_retry", "/s/err_500", DOC1, true),
      "error",
      "Retryable guest share error with .topbar + load-error gate MUST return 'error', NEVER 'accepted'"
    );

    // Guest share STILL LOADING: guest .topbar + .boot-loader -> 'pending' (NOT 'accepted'!)
    const envGuestLoading = createFakeBrowserEnv({
      router: () => true,
      selectors: new Set([".topbar", ".boot-loader"]),
      pathname: "/s/loading_1",
      bootObj: { mode: "share", shareId: "loading_1" },
    });
    stampDocToken(deepLinkKt, envGuestLoading, DOC1);
    assert.equal(
      runDispatcherScript(deepLinkKt, envGuestLoading, "buildDispatchScript", "c_load", "/s/loading_1", DOC1, true),
      "awaiting_boot",
      "Guest share with .topbar + .boot-loader must stay 'awaiting_boot'"
    );

    // Guest share VALID & LOADED (unlocked): positive content signal (.detail-page-wrap .detail-card .detail-content + .detail-title) -> 'accepted'!
    let calledPublic = false;
    const envPub = createFakeBrowserEnv({
      router: () => {
        calledPublic = true;
        return false;
      },
      selectors: new Set([
        ".topbar",
        ".detail-page-wrap .detail-card .detail-content",
        ".detail-page-wrap .detail-card .detail-title",
      ]),
      pathname: "/s/public_1",
      bootObj: { mode: "share", shareId: "public_1" },
    });
    stampDocToken(deepLinkKt, envPub, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, envPub, "buildDispatchScript", "c3", "/s/public_1", DOC1, true), "accepted");
    assert.equal(calledPublic, false, "Valid public share guest cold-start must not clobber rendered share");

    // Guest share VALID & PASSWORD-PROTECTED (#unlock-form inside .detail-card .detail-content) -> 'accepted'!
    const envPubPwd = createFakeBrowserEnv({
      router: () => false,
      selectors: new Set([
        ".topbar",
        ".detail-page-wrap .detail-card .detail-content",
        ".detail-page-wrap .detail-card #unlock-form",
      ]),
      pathname: "/s/public_pwd",
      bootObj: { mode: "share", shareId: "public_pwd" },
    });
    stampDocToken(deepLinkKt, envPubPwd, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, envPubPwd, "buildDispatchScript", "c3p", "/s/public_pwd", DOC1, true), "accepted");

    // Cold-start authenticated confirmation: waits for post-boot settled shell then verifies real router return!
    let calledAuthed = false;
    const envAuthedCold = createFakeBrowserEnv({
      router: () => {
        calledAuthed = true;
        return false;
      },
      selectors: new Set([".boot-loader"]),
    });
    stampDocToken(deepLinkKt, envAuthedCold, DOC1);
    assert.equal(runDispatcherScript(deepLinkKt, envAuthedCold, "buildDispatchScript", "c4", "/#tab=photos", DOC1, true), "awaiting_boot");
    assert.equal(calledAuthed, false, "Cold-start authenticated target must NOT invoke router while .boot-loader is visible");
    envAuthedCold.selectors.delete(".boot-loader");
    envAuthedCold.selectors.add(".topbar");
    envAuthedCold.selectors.add(".topbar .nav-tabs");
    assert.equal(
      runDispatcherScript(deepLinkKt, envAuthedCold, "buildPollDispatchScript", "c4", "/#tab=photos", DOC1, true),
      "rejected",
      "Cold-start authenticated confirmation must verify actual router return (false -> rejected)"
    );
    assert.equal(calledAuthed, true);
  }

  // 8. [R5 / R4-Major-1,2,4] Surgical closure contract checks
  assert.ok(
    deepLinkKt.includes("private var activeMainFrameLoadId: Long = 0L") &&
      deepLinkKt.includes("private var committedDocToken: String? = null") &&
      deepLinkKt.includes("private var activeLoadCommitted: Boolean = false") &&
      deepLinkKt.includes("private var pendingDeferredSavedAtMs: Long = 0L") &&
      deepLinkKt.includes("fun shouldProbeHealthyCommitAfterPreCommitError(") &&
      deepLinkKt.includes("fun onVerifiedHealthyCommitAfterPreCommitError(") &&
      deepLinkKt.includes("fun buildHealthyHubDocumentProbeScript(") &&
      deepLinkKt.includes("class NotificationDeepLinkPollBudget(") &&
      deepLinkKt.includes("BOOT_READINESS_TIMEOUT_MS = 18_000L") &&
      deepLinkKt.includes("ROUTER_ACK_TIMEOUT_MS = 5_000L") &&
      deepLinkKt.includes("NotificationJsDispatchStatus.AWAITING_BOOT") &&
      deepLinkKt.includes("fun isExpectedPostAuthDestination(") &&
      deepLinkKt.includes("val expectedDocToken: String") &&
      deepLinkKt.includes("val mainFrameLoadId: Long") &&
      deepLinkKt.includes("if (liveWebViewUrl.isNullOrBlank() ||"),
    "NotificationDeepLinkController must implement R5 closures (expired-prune before OAuth, pre-commit error health probe recovery, split 18s/5s poll budgets)"
  );
  assert.ok(
    mainKt.includes("val correlated = notificationDeepLinkController.onPageFinishedObserved(") &&
      mainKt.includes("if (!correlated) {") &&
      mainKt.includes("val docToken = notificationDeepLinkController.currentCommittedDocToken()") &&
      mainKt.includes("shouldProbeHealthyCommitAfterPreCommitError(") &&
      mainKt.includes("buildHealthyHubDocumentProbeScript(") &&
      mainKt.includes("previousDocToken = previousDocToken") &&
      mainKt.includes("parseHealthyHubDocumentProbeStatus(rawProbe)") &&
      mainKt.includes("armNotificationTicketWatchdog(ticket)") &&
      mainKt.includes("checkActiveTicketDeadline(ticket)") &&
      mainKt.includes("onTicketWatchdogTimeout(ticket)") &&
      mainKt.includes("onVerifiedHealthyCommitAfterPreCommitError(") &&
      mainKt.includes("monotonicClockMs = { SystemClock.elapsedRealtime() }") &&
      mainKt.includes("scheduleNotificationDispatchPoll(ticket, outcome.pollDelayMs)") &&
      mainKt.includes("requestUrl = request.url?.toString()") &&
      mainKt.includes("if (!sameDocHashChange) {") &&
      mainKt.includes("notificationDeepLinkController.beginNavigation(url)"),
    "MainActivity must wire live-DOM health probe recovery, monotonicClockMs, and split poll delay scheduling"
  );

  // 9. [R4 / R3 Major 3] Single-source NotificationPrefs deferred OAuth persistence + full cancel/expiry cleanup
  assert.ok(
    deepLinkKt.includes("data class DeferredOAuthDeepLinkRecord(") &&
      deepLinkKt.includes("interface DeferredOAuthTargetStore") &&
      deepLinkKt.includes("val pendingIsAuthDeferred: Boolean = false") &&
      deepLinkKt.includes("val pendingSavedAtMs: Long = 0L") &&
      deepLinkKt.includes("private enum class DeferredStoreReconcileStatus") &&
      deepLinkKt.includes("DEFERRED_OAUTH_TTL_MS = 10L * 60L * 1000L") &&
      deepLinkKt.includes("MAX_DEFERRED_RECORD_JSON_BYTES = 1024") &&
      deepLinkKt.includes("MAX_DEFERRED_DELIVERY_ATTEMPTS = 3") &&
      deepLinkKt.includes("NotificationJsCallbackAction.DEFER_UNAUTHENTICATED") &&
      deepLinkKt.includes("fun onMobileOAuthCancelled()") &&
      deepLinkKt.includes("fun onLogoutOrAccountChanged()") &&
      deepLinkKt.includes("fun onExplicitNonNotificationNavigation()"),
    "NotificationDeepLink.kt must make NotificationPrefs the single authoritative source for deferred OAuth targets with full cancel/expiry cleanup"
  );
  assert.ok(
    prefsKt.includes('KEY_DEFERRED_OAUTH_DEEPLINK = "deferred_oauth_deeplink_v1"') &&
      prefsKt.includes("fun clearDeferredOAuthDeepLink(") &&
      prefsKt.includes("fun deferredOAuthTargetStore(") &&
      prefsKt.includes("MAX_DEFERRED_RECORD_JSON_BYTES") &&
      prefsKt.includes("e.remove(KEY_DEFERRED_OAUTH_DEEPLINK)"),
    "NotificationPrefs.kt must expose clearDeferredOAuthDeepLink and bounded deferredOAuthTargetStore"
  );
  assert.ok(
    mainKt.includes("deferredStore = NotificationPrefs.deferredOAuthTargetStore(this, BASE_URL)") &&
      mainKt.includes("NotificationPrefs.clearDeferredOAuthDeepLink(this)") &&
      mainKt.includes("STATE_KEY_PENDING_NOTIF_AUTH_DEFERRED") &&
      mainKt.includes("STATE_KEY_PENDING_NOTIF_SAVED_AT") &&
      mainKt.includes("!notifState.pendingIsAuthDeferred") &&
      mainKt.includes("notificationDeepLinkController.onLogoutOrAccountChanged()") &&
      mainKt.includes("notificationDeepLinkController.onExplicitNonNotificationNavigation()") &&
      mainKt.includes("STATE_KEY_LOGIN_ATTEMPT_ID"),
    "MainActivity.kt must never save auth-deferred targets in savedInstanceState and must clear NotificationPrefs on OAuth cancel & logout"
  );

  // 10. [Preserved R1 Minor 3] Custom Tab & ACTION_VIEW exception guard (never loads /a/* in WebView)
  const customTabFnMatch = mainKt.match(/private fun openThemedCustomTab\(url: String\): Boolean \{[\s\S]*?\n    \}/);
  assert.ok(customTabFnMatch, "Could not locate openThemedCustomTab(url: String): Boolean in MainActivity.kt");
  const customTabFn = customTabFnMatch[0];
  assert.ok(
    customTabFn.includes("tabsIntent.launchUrl(this, uri)") &&
      customTabFn.includes("startActivity(viewIntent)") &&
      (customTabFn.match(/catch \(_: ActivityNotFoundException\)/g) || []).length >= 2 &&
      (customTabFn.match(/catch \(_: SecurityException\)/g) || []).length >= 2 &&
      customTabFn.includes("Toast.makeText(") &&
      !customTabFn.includes("webView.loadUrl")
  );

  // 11. Manifest, version lock & redlines
  assert.ok(
    gradle.includes('namespace = "org.orangehub.app"') &&
      gradle.includes("ANDROID_APPLICATION_ID") &&
      gradle.includes("applicationId = appId")
  );
  assert.ok(gradle.includes("signingConfigs") && gradle.includes("ANDROID_KEYSTORE") && gradle.includes("FAMILYHUB_KEYSTORE"));
  assert.ok(
    gradle.includes("val baseVersionCode = 1") &&
      gradle.includes("versionCode = effectiveVersionCode") &&
      gradle.includes('versionName = "0.1.0"') &&
      gradle.includes("ANDROID_VERSION_CODE_OFFSET") &&
      gradle.includes("ANDROID_VERSION_CODE_OVERRIDE")
  );
  assert.ok(gradle.includes('resValue("string", "app_name", appName)') && !stringsXml.includes('<string name="app_name">'));
  assert.ok(
    manifest.includes('android:allowBackup="false"') &&
      !manifest.includes('android:pathPrefix="/a/"') &&
      manifest.includes('android:scheme="${mobileUrlScheme}"')
  );

  // 12. JUnit test coverage assertions for all 4 R4 fixes + preserved R1/R2/R3 regressions
  const requiredUnitTestTokens = [
    "javascript:alert(1)",
    "data:text/html",
    "file:///etc/passwd",
    "content://",
    "intent:#Intent",
    "vbscript:",
    "blob:",
    "about:blank",
    "//evil.com",
    "@evil.com",
    "allocateIdentity",
    "1_000_000_001L",
    "${NotificationDeepLinkIds.NOTIFICATION_URI_SCHEME}://event/post/200000",
    "orange_hub_notif_v2",
    "LEGACY_V235_ID_MAX",
    "BACKUP_FOREGROUND_NOTIFICATION_ID",
    "verifySignedIntent",
    "android.intent.action.VIEW",
    "android.intent.action.SEND",
    "maxConsumedTokensBytes = 128",
    "buildStampDocTokenScript",
    "isBootSettled",
    "isPublicShareContentReady",
    "CONTINUE_POLLING",
    "KEEP_PENDING_ON_REJECTED",
    "FALLBACK_LOAD_URL",
    "onMainFrameHttpError(502",
    "DISCARD_STALE",
    "DEFER_UNAUTHENTICATED",
    "InMemoryDeferredStore",
    "DEFERRED_OAUTH_TTL_MS",
    "MAX_DEFERRED_DELIVERY_ATTEMPTS",
    "onLogoutOrAccountChanged",
    "onExplicitNonNotificationNavigation",
    "controller_distinguishesReloadOfSameUrlSupportsSpaReplaceStateFailsClosedOnNullAndTightensAuthTransitions",
    "controller_enforcesNotificationPrefsAsSingleSourceOfTruthAgainstStaleSavedInstanceStateBundles",
    "controller_prunesExpiredForegroundParkedTargetBeforeOAuthStartAndNeverRenewsSavedAtMs",
    "controller_recoversVerifiedHealthyCommitAfterAmbiguousPreCommitSameUrlErrorAndPreservesPendingOnRealError",
    "controller_separatesBootReadiness18sDeadlineFromRouterAck5sDeadline",
    "asciiPhotoSearch358",
    "cjk87",
    "cjk40",
    "cjkExact512",
    "canonical_target_too_long",
    "OPEN_CUSTOM_TAB",
  ];
  for (const tok of requiredUnitTestTokens) {
    assert.ok(
      unitTestKt.includes(tok),
      `NotificationDeepLinkTest.kt missing expected R5 test coverage token: ${tok}`
    );
  }
}

async function runNativePromiseDispatcherChecks() {
  const deepLinkKt = read("android/app/src/main/java/org/orangehub/app/NotificationDeepLink.kt");
  const DOC = "d_native_promise_tok";
  for (const tc of [
    { name: "Promise.resolve(true)", fn: () => Promise.resolve(true), expected: "accepted" },
    { name: "Promise.resolve(false)", fn: () => Promise.resolve(false), expected: "rejected" },
    { name: "Promise.reject", fn: () => Promise.reject(new Error("async-fail")), expected: "error" },
  ]) {
    const env = createFakeBrowserEnv({
      router: tc.fn,
      selectors: new Set([".topbar", ".topbar .nav-tabs"]),
    });
    stampDocToken(deepLinkKt, env, DOC);
    const r0 = runDispatcherScript(deepLinkKt, env, "buildDispatchScript", `np_${tc.name}`, "/s/native_p", DOC, false);
    assert.equal(r0, "pending", `${tc.name} must initially return 'pending'`);
    await new Promise((r) => setTimeout(r, 0));
    const r1 = runDispatcherScript(deepLinkKt, env, "buildPollDispatchScript", `np_${tc.name}`, "/s/native_p", DOC, false);
    assert.equal(r1, tc.expected, `${tc.name} must settle to ${tc.expected} after microtask`);
  }

  // Also verify pre-boot async Promise: wait for boot settlement -> THEN invoke async Promise returning false -> 'rejected'!
  let booted = false;
  let preBootCalls = 0;
  const envPreAsync = createFakeBrowserEnv({
    router: () => {
      if (!booted) {
        preBootCalls += 1;
        return true;
      }
      return Promise.resolve(false);
    },
    selectors: new Set([".boot-loader"]),
  });
  stampDocToken(deepLinkKt, envPreAsync, DOC);
  assert.equal(runDispatcherScript(deepLinkKt, envPreAsync, "buildDispatchScript", "np_pre", "/s/async_404", DOC, false), "awaiting_boot");
  assert.equal(preBootCalls, 0);
  booted = true;
  envPreAsync.selectors.delete(".boot-loader");
  envPreAsync.selectors.add(".topbar");
  envPreAsync.selectors.add(".topbar .nav-tabs");
  assert.equal(runDispatcherScript(deepLinkKt, envPreAsync, "buildPollDispatchScript", "np_pre", "/s/async_404", DOC, false), "pending");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(runDispatcherScript(deepLinkKt, envPreAsync, "buildPollDispatchScript", "np_pre", "/s/async_404", DOC, false), "rejected");
  assert.equal(preBootCalls, 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAndroidNotificationDeepLinkChecks();
  await runNativePromiseDispatcherChecks();
  console.log("ALL Android notification deep-link Round 5 contract, live VM, parity & security checks passed!");
}
