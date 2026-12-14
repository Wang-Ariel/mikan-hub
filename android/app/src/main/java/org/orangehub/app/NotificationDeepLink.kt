package org.orangehub.app

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.UUID
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

enum class NotificationTargetKind {
    HUB_SPA,
    SHARE,
    ARTIFACT
}

data class ValidatedNotificationTarget(
    val valid: Boolean,
    val canonicalPath: String,
    val canonicalUrl: String,
    val kind: NotificationTargetKind,
    val reason: String = "ok"
)

/**
 * Pure-Kotlin strict same-origin / relative-path notification deep-link validator
 * aligned 100% with Web Batch 1 (family-hub/server.js, family-sw.js, app.js).
 *
 * Zero Android framework dependencies so every rule is cleanly JUnit-testable on the JVM.
 * Invalid or missing input ALWAYS fails closed safely to "/".
 */
object NotificationDeepLinkValidator {
    const val MAX_RAW_TARGET_LENGTH = 2048
    const val MAX_TARGET_LENGTH = 512
    const val MAX_RELATIVE_INPUT_LENGTH = MAX_TARGET_LENGTH
    const val MAX_PARAM_VALUE_LENGTH = 120
    const val DEFAULT_FALLBACK_PATH = "/"

    private val HEX_UPPER = charArrayOf(
        '0', '1', '2', '3', '4', '5', '6', '7',
        '8', '9', 'A', 'B', 'C', 'D', 'E', 'F'
    )

    private val SHARE_ID_RE = Regex("^[A-Za-z0-9_-]{3,50}$")
    private val ARTIFACT_SLUG_RE = Regex("^[a-z0-9][a-z0-9._-]{0,79}$")
    private val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
    private val DATE_RE = Regex("^\\d{4}-\\d{2}-\\d{2}$")
    private val ENCODED_UNSAFE_RE = Regex("%(?:00|0a|0d|5c)", RegexOption.IGNORE_CASE)
    private val SCHEME_RE = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")
    private val DANGEROUS_SCHEME_RE = Regex(
        "(?:^|[\\s/=?&#])(?:javascript|vbscript|data|file|blob|content|intent|about):",
        RegexOption.IGNORE_CASE
    )
    private val SHARE_ROUTE_RE = Regex("^/(?:s|share)/([^/]+)$")
    private val ARTIFACT_ROUTE_RE = Regex("^/a/([^/]+)/?$")
    private val AUTHORITY_HOST_PORT_RE = Regex("^[A-Za-z0-9.-]+(?::\\d{1,5})?$")

    private val ALLOWED_TABS = setOf("store", "mine", "photos")
    private val ALLOWED_CATS = setOf("all", "web", "pet", "photo", "doc", "software", "other")
    private val ALLOWED_MINE_FILTERS = setOf("all", "family", "private", "public")
    private val ALLOWED_PHOTO_SUBTABS = setOf("timeline", "explore", "albums", "shared", "trash")
    private val ALLOWED_PHOTO_FILTERS = setOf("all", "favorites", "archive")

    private data class ParsedBaseOrigin(
        val origin: String,
        val scheme: String,
        val host: String,
        val effectivePort: Int
    )

    private data class ParamCheckResult(
        val ok: Boolean,
        val encodedQuery: String = "",
        val shareFromParam: String = "",
        val reason: String = "ok"
    )

    private fun hasControlChars(raw: String): Boolean {
        for (ch in raw) {
            if (ch.code in 0x00..0x1F || ch.code == 0x7F) return true
        }
        return false
    }

    private fun defaultPortForScheme(scheme: String): Int = when (scheme) {
        "https" -> 443
        "http" -> 80
        else -> -1
    }

    private fun parseBaseOrigin(rawBaseOrigin: String?): ParsedBaseOrigin {
        val fallback = ParsedBaseOrigin(
            origin = OriginGuard.BASE_URL,
            scheme = "https",
            host = OriginGuard.BASE_HOST.lowercase(Locale.ROOT),
            effectivePort = 443
        )
        if (rawBaseOrigin.isNullOrBlank()) return fallback
        val trimmed = rawBaseOrigin.trim().trimEnd('/')
        if (hasControlChars(trimmed) || trimmed.contains('\\')) return fallback
        return try {
            val uri = URI(trimmed)
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return fallback
            if (scheme != "https" && scheme != "http") return fallback
            if (uri.isOpaque || uri.rawUserInfo != null) return fallback
            val host = uri.host?.lowercase(Locale.ROOT) ?: return fallback
            if (host.isEmpty()) return fallback
            val effectivePort = if (uri.port != -1) uri.port else defaultPortForScheme(scheme)
            if (effectivePort <= 0) return fallback
            val normalizedOrigin = if (uri.port != -1 && uri.port != defaultPortForScheme(scheme)) {
                "$scheme://$host:${uri.port}"
            } else {
                "$scheme://$host"
            }
            ParsedBaseOrigin(
                origin = normalizedOrigin,
                scheme = scheme,
                host = host,
                effectivePort = effectivePort
            )
        } catch (_: Exception) {
            fallback
        }
    }

    private fun hexVal(ch: Char): Int = when (ch) {
        in '0'..'9' -> ch - '0'
        in 'a'..'f' -> ch - 'a' + 10
        in 'A'..'F' -> ch - 'A' + 10
        else -> -1
    }

    internal fun percentDecodeUtf8(raw: String, plusAsSpace: Boolean): String? {
        val out = ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            when {
                ch == '%' -> {
                    if (i + 2 >= raw.length) return null
                    val hi = hexVal(raw[i + 1])
                    val lo = hexVal(raw[i + 2])
                    if (hi < 0 || lo < 0) return null
                    out.write((hi shl 4) or lo)
                    i += 3
                }
                plusAsSpace && ch == '+' -> {
                    out.write(' '.code)
                    i++
                }
                else -> {
                    val cp = Character.codePointAt(raw, i)
                    val charCount = Character.charCount(cp)
                    val bytes = String(Character.toChars(cp)).toByteArray(Charsets.UTF_8)
                    out.write(bytes)
                    i += charCount
                }
            }
        }
        return try {
            val decoder = Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
            decoder.decode(ByteBuffer.wrap(out.toByteArray())).toString()
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Exact WHATWG application/x-www-form-urlencoded serializer matching JavaScript
     * `URLSearchParams.prototype.toString()` used in family-hub/server.js:
     *  - 0x20 (' ') -> '+'
     *  - unreserved bytes kept verbatim: '*', '-', '.', '0'-'9', 'A'-'Z', '_', 'a'-'z'
     *  - all other UTF-8 bytes (including '~') -> uppercase %XX
     */
    internal fun encodeUrlSearchParam(value: String): String {
        val bytes = value.toByteArray(Charsets.UTF_8)
        val sb = StringBuilder(bytes.size)
        for (b in bytes) {
            val c = b.toInt() and 0xFF
            if (c == 0x20) {
                sb.append('+')
            } else {
                val isUnreserved = (c in 'A'.code..'Z'.code) ||
                    (c in 'a'.code..'z'.code) ||
                    (c in '0'.code..'9'.code) ||
                    c == '*'.code || c == '-'.code || c == '.'.code || c == '_'.code
                if (isUnreserved) {
                    sb.append(c.toChar())
                } else {
                    sb.append('%')
                    sb.append(HEX_UPPER[(c ushr 4) and 0x0F])
                    sb.append(HEX_UPPER[c and 0x0F])
                }
            }
        }
        return sb.toString()
    }

    private fun validateParamPairs(rawParams: String): ParamCheckResult {
        val clean = LinkedHashMap<String, String>()
        var shareFromParam = ""
        val parts = rawParams.split('&')
        for (part in parts) {
            if (part.isEmpty()) continue
            val eqIdx = part.indexOf('=')
            val rawKey = if (eqIdx >= 0) part.substring(0, eqIdx) else part
            val rawVal = if (eqIdx >= 0) part.substring(eqIdx + 1) else ""
            val key = percentDecodeUtf8(rawKey, plusAsSpace = true)
                ?: return ParamCheckResult(ok = false, reason = "malformed_param_key")
            val decodedVal = percentDecodeUtf8(rawVal, plusAsSpace = true)
                ?: return ParamCheckResult(ok = false, reason = "malformed_param_value")
            if (hasControlChars(key) || hasControlChars(decodedVal)) {
                return ParamCheckResult(ok = false, reason = "control_char_in_param")
            }
            val v = decodedVal.trim()
            if (v.isEmpty() || v.length > MAX_PARAM_VALUE_LENGTH) {
                return ParamCheckResult(ok = false, reason = "invalid_param_$key")
            }
            when (key) {
                "tab" -> {
                    if (v !in ALLOWED_TABS) return ParamCheckResult(ok = false, reason = "invalid_tab")
                    clean[key] = v
                }
                "share" -> {
                    if (!SHARE_ID_RE.matches(v)) return ParamCheckResult(ok = false, reason = "invalid_share_param")
                    shareFromParam = v
                    clean[key] = v
                }
                "cat" -> {
                    if (v !in ALLOWED_CATS) return ParamCheckResult(ok = false, reason = "invalid_cat")
                    clean[key] = v
                }
                "mf" -> {
                    if (v !in ALLOWED_MINE_FILTERS) return ParamCheckResult(ok = false, reason = "invalid_mf")
                    clean[key] = v
                }
                "sub" -> {
                    if (v !in ALLOWED_PHOTO_SUBTABS) return ParamCheckResult(ok = false, reason = "invalid_sub")
                    clean[key] = v
                }
                "pf" -> {
                    if (v !in ALLOWED_PHOTO_FILTERS) return ParamCheckResult(ok = false, reason = "invalid_pf")
                    clean[key] = v
                }
                "album", "person" -> {
                    if (!UUID_RE.matches(v)) return ParamCheckResult(ok = false, reason = "invalid_$key")
                    clean[key] = v
                }
                "view" -> {
                    if (v != "duplicates") return ParamCheckResult(ok = false, reason = "invalid_view")
                    clean[key] = v
                }
                "from", "to" -> {
                    if (!DATE_RE.matches(v)) return ParamCheckResult(ok = false, reason = "invalid_$key")
                    clean[key] = v
                }
                "city", "q" -> {
                    if (DANGEROUS_SCHEME_RE.containsMatchIn(v)) {
                        return ParamCheckResult(ok = false, reason = "unsafe_$key")
                    }
                    clean[key] = v
                }
                else -> return ParamCheckResult(ok = false, reason = "disallowed_param_$key")
            }
        }
        val encoded = clean.entries.joinToString("&") { (k, v) ->
            "${encodeUrlSearchParam(k)}=${encodeUrlSearchParam(v)}"
        }
        return ParamCheckResult(ok = true, encodedQuery = encoded, shareFromParam = shareFromParam)
    }

    /**
     * Extracts the raw target string from a server notification JSON payload.
     * Matches family-hub/server.js SSE and poll payloads ("target" and "url"),
     * with fallback support for "targetUrl" and "deepLink".
     */
    fun extractTargetFromPayload(payload: JSONObject?): String {
        if (payload == null) return DEFAULT_FALLBACK_PATH
        val keys = arrayOf("target", "targetUrl", "url", "deepLink")
        for (key in keys) {
            if (payload.has(key) && !payload.isNull(key)) {
                val raw = payload.opt(key)
                if (raw is String && raw.isNotBlank()) {
                    return raw
                }
            }
        }
        return DEFAULT_FALLBACK_PATH
    }

    fun extractAndValidateTarget(
        payload: JSONObject?,
        baseOrigin: String = OriginGuard.BASE_URL
    ): ValidatedNotificationTarget {
        return validate(extractTargetFromPayload(payload), baseOrigin)
    }

    fun normalize(rawTarget: String?, baseOrigin: String = OriginGuard.BASE_URL): String {
        return validate(rawTarget, baseOrigin).canonicalPath
    }

    fun validate(
        rawTarget: String?,
        baseOrigin: String = OriginGuard.BASE_URL
    ): ValidatedNotificationTarget {
        val base = parseBaseOrigin(baseOrigin)
        fun failClosed(reason: String) = ValidatedNotificationTarget(
            valid = false,
            canonicalPath = DEFAULT_FALLBACK_PATH,
            canonicalUrl = "${base.origin}/",
            kind = NotificationTargetKind.HUB_SPA,
            reason = reason
        )

        fun accept(canonicalPath: String, kind: NotificationTargetKind): ValidatedNotificationTarget {
            if (canonicalPath.length > MAX_TARGET_LENGTH) {
                return failClosed("canonical_target_too_long")
            }
            return ValidatedNotificationTarget(
                valid = true,
                canonicalPath = canonicalPath,
                canonicalUrl = "${base.origin}$canonicalPath",
                kind = kind
            )
        }

        if (rawTarget == null) return failClosed("null_target")
        if (hasControlChars(rawTarget)) return failClosed("control_chars")

        val trimmed = rawTarget.trim()
        if (trimmed.isEmpty()) return failClosed("empty_target")
        if (trimmed.length > MAX_RAW_TARGET_LENGTH) return failClosed("too_long")
        if (trimmed.contains('\\')) return failClosed("backslash_not_allowed")
        if (ENCODED_UNSAFE_RE.containsMatchIn(trimmed)) return failClosed("encoded_unsafe_chars")

        val relativeInput: String = when {
            trimmed.startsWith("//") -> return failClosed("protocol_relative_not_allowed")
            trimmed.startsWith("/") -> trimmed
            SCHEME_RE.containsMatchIn(trimmed) -> {
                // Split off query/fragment before java.net.URI parsing so spaces/non-ASCII in
                // same-origin query/hash params behave identically to JS URL / URLSearchParams.
                val qIdx = trimmed.indexOf('?')
                val hIdx = trimmed.indexOf('#')
                val delimIdx = when {
                    qIdx >= 0 && hIdx >= 0 -> minOf(qIdx, hIdx)
                    qIdx >= 0 -> qIdx
                    hIdx >= 0 -> hIdx
                    else -> -1
                }
                val head = if (delimIdx >= 0) trimmed.substring(0, delimIdx) else trimmed
                val tail = if (delimIdx >= 0) trimmed.substring(delimIdx) else ""

                val uri = try {
                    URI(head)
                } catch (_: Exception) {
                    return failClosed("invalid_uri_syntax")
                }
                if (uri.isOpaque) return failClosed("opaque_scheme_not_allowed")
                val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return failClosed("missing_scheme")
                if (scheme != base.scheme) return failClosed("scheme_mismatch")

                val rawAuthority = uri.rawAuthority ?: return failClosed("missing_authority")
                if (uri.rawUserInfo != null || uri.userInfo != null || rawAuthority.contains('@')) {
                    return failClosed("userinfo_not_allowed")
                }
                if (!AUTHORITY_HOST_PORT_RE.matches(rawAuthority)) {
                    return failClosed("invalid_authority")
                }
                val host = uri.host?.lowercase(Locale.ROOT) ?: return failClosed("missing_host")
                if (host != base.host) return failClosed("origin_mismatch")

                val effectivePort = if (uri.port != -1) uri.port else defaultPortForScheme(scheme)
                if (effectivePort != base.effectivePort) return failClosed("port_mismatch")

                val pathPart = uri.rawPath.orEmpty().ifEmpty { "/" }
                if (!pathPart.startsWith("/") || pathPart.startsWith("//")) {
                    return failClosed("unsafe_path_prefix")
                }
                "$pathPart$tail"
            }
            else -> return failClosed("unsafe_prefix_or_scheme")
        }

        // Enforce 512-char limit on BOTH the relative input (matching server.js & app.js
        // trimmed.length > 512) AND the canonical WHATWG-encoded output (accept() above),
        // guaranteeing strict idempotency: normalize(normalize(x)) == normalize(x) and len <= 512.
        if (relativeInput.length > MAX_TARGET_LENGTH) {
            return failClosed("relative_target_too_long")
        }

        val hashIdx = relativeInput.indexOf('#')
        val beforeHash = if (hashIdx >= 0) relativeInput.substring(0, hashIdx) else relativeInput
        val rawFragment = if (hashIdx >= 0) relativeInput.substring(hashIdx + 1) else null

        val queryIdx = beforeHash.indexOf('?')
        val rawPath = if (queryIdx >= 0) beforeHash.substring(0, queryIdx) else beforeHash
        val rawQuery = if (queryIdx >= 0) beforeHash.substring(queryIdx + 1) else null

        if (!rawPath.startsWith("/") || rawPath.startsWith("//") || rawPath.contains("//") ||
            rawPath.contains('\\') || rawPath.contains(':') || rawPath.any { it == ' ' }
        ) {
            return failClosed("unsafe_raw_path")
        }

        val rawSegments = rawPath.split('/').filter { it.isNotEmpty() }
        if (rawSegments.any { it == "." || it == ".." }) {
            return failClosed("path_traversal")
        }

        val decodedPath = percentDecodeUtf8(rawPath, plusAsSpace = false)
            ?: return failClosed("malformed_encoding")
        if (hasControlChars(decodedPath) || decodedPath.contains('\\') ||
            decodedPath.contains("//") || decodedPath.contains(':')
        ) {
            return failClosed("unsafe_decoded_path")
        }
        val decodedSegments = decodedPath.split('/').filter { it.isNotEmpty() }
        if (decodedSegments.any { it == "." || it == ".." }) {
            return failClosed("path_traversal")
        }

        // 1. Canonical share route: /s/:id or /share/:id -> /s/:id
        val shareMatch = SHARE_ROUTE_RE.matchEntire(decodedPath)
        if (shareMatch != null) {
            val shareId = shareMatch.groupValues[1]
            if (!SHARE_ID_RE.matches(shareId)) return failClosed("invalid_share_id")
            if (rawQuery != null || rawFragment != null) return failClosed("unexpected_share_params")
            return accept("/s/$shareId", NotificationTargetKind.SHARE)
        }

        // 2. Canonical hosted artifact root route: /a/:slug/ (opened outside privileged WebView)
        val artMatch = ARTIFACT_ROUTE_RE.matchEntire(decodedPath)
        if (artMatch != null) {
            val slug = artMatch.groupValues[1]
            if (!ARTIFACT_SLUG_RE.matches(slug)) return failClosed("invalid_artifact_slug")
            if (rawQuery != null || rawFragment != null) return failClosed("unexpected_artifact_params")
            return accept("/a/$slug/", NotificationTargetKind.ARTIFACT)
        }

        // 3. Hub SPA routes: /, /family, /store with strictly allowlisted query/hash params
        if (decodedPath == "/" || decodedPath == "/family" || decodedPath == "/store") {
            val queryCheck = if (!rawQuery.isNullOrEmpty()) {
                validateParamPairs(rawQuery)
            } else {
                ParamCheckResult(ok = true)
            }
            if (!queryCheck.ok) return failClosed(queryCheck.reason)

            var cleanHashStr = ""
            var shareFromHash = ""
            if (!rawFragment.isNullOrEmpty()) {
                if (rawFragment.startsWith("/") ||
                    rawFragment.contains('\\') ||
                    SCHEME_RE.containsMatchIn(rawFragment) ||
                    DANGEROUS_SCHEME_RE.containsMatchIn(rawFragment)
                ) {
                    return failClosed("unsafe_hash")
                }
                val hashCheck = validateParamPairs(rawFragment)
                if (!hashCheck.ok) return failClosed(hashCheck.reason)
                cleanHashStr = hashCheck.encodedQuery
                shareFromHash = hashCheck.shareFromParam
            }

            val shareTargetId = queryCheck.shareFromParam.ifEmpty { shareFromHash }
            if (shareTargetId.isNotEmpty()) {
                return accept("/s/$shareTargetId", NotificationTargetKind.SHARE)
            }

            val qPart = if (queryCheck.encodedQuery.isNotEmpty()) "?${queryCheck.encodedQuery}" else ""
            val hPart = if (cleanHashStr.isNotEmpty()) "#$cleanHashStr" else ""
            return accept("/$qPart$hPart", NotificationTargetKind.HUB_SPA)
        }

        return failClosed("path_not_allowlisted")
    }
}

data class NotificationIdentity(
    val notificationId: Int,
    val requestCode: Int,
    val eventUri: String,
    val postingId: Int,
    val serverEventId: Long,
    val effectiveEventId: Long,
    val notificationTag: String = NotificationDeepLinkIds.NOTIFICATION_TAG
)

/**
 * Collision-free, upgrade-safe notification ID, dedicated notification tag,
 * PendingIntent requestCode, Intent data URI, and bounded replay token allocation.
 *
 * - Legacy v2.3.5 posted untagged notifications in [42_000 .. 141_999].
 * - Every post-upgrade notification allocates a persisted monotonic positive 31-bit posting ID
 *   across [POSTING_ID_MIN (200_000) .. POSTING_ID_MAX (Int.MAX_VALUE - 1)] AND posts with
 *   dedicated tag NOTIFICATION_TAG ("orange_hub_notif_v2"), guaranteeing zero collisions with
 *   legacy v2.3.5 tray entries, 0, or reserved foreground IDs (41001, 41002).
 * - Uses that unique posting ID for notificationId, PendingIntent requestCode, and Intent
 *   data URI (`<NOTIFICATION_URI_SCHEME>://event/post/<postingId>`), eliminating ALL modulo aliasing
 *   across positive server IDs, reused server IDs, and missing server IDs while preserving
 *   serverEventId as metadata.
 */
object NotificationDeepLinkIds {
    const val ACTION_OPEN_NOTIFICATION_DEEPLINK = "${BuildConfig.APPLICATION_ID}.ACTION_OPEN_NOTIFICATION_DEEPLINK"
    const val NOTIFICATION_TAG = "orange_hub_notif_v2"
    const val NOTIFICATION_URI_SCHEME = BuildConfig.NOTIFICATION_URI_SCHEME
    const val NOTIFICATION_URI_HOST = "event"
    const val FOREGROUND_NOTIFICATION_ID = 41001
    const val BACKUP_FOREGROUND_NOTIFICATION_ID = 41002
    const val LEGACY_V235_ID_MIN = 42_000
    const val LEGACY_V235_ID_MAX = 141_999
    const val POSTING_ID_MIN = 200_000
    const val POSTING_ID_MAX = Int.MAX_VALUE - 1

    private val NON_TOKEN_CHAR_RE = Regex("[^A-Za-z0-9._-]")

    fun nextPostingId(previous: Int): Int {
        return if (previous < POSTING_ID_MIN || previous >= POSTING_ID_MAX) {
            POSTING_ID_MIN
        } else {
            previous + 1
        }
    }

    fun allocateIdentity(
        serverEventId: Long,
        allocatePostingId: () -> Int
    ): NotificationIdentity {
        val rawPosting = allocatePostingId()
        val postingId = if (rawPosting in POSTING_ID_MIN..POSTING_ID_MAX) {
            rawPosting
        } else {
            nextPostingId(rawPosting)
        }
        val cleanServerId = if (serverEventId > 0L) serverEventId else 0L
        val effectiveId = if (cleanServerId > 0L) cleanServerId else -postingId.toLong()
        return NotificationIdentity(
            notificationId = postingId,
            requestCode = postingId,
            eventUri = "$NOTIFICATION_URI_SCHEME://$NOTIFICATION_URI_HOST/post/$postingId",
            postingId = postingId,
            serverEventId = cleanServerId,
            effectiveEventId = effectiveId,
            notificationTag = NOTIFICATION_TAG
        )
    }

    /**
     * Builds a bounded ASCII replay token (<= 64 chars) incorporating the unique postingId
     * and random nonce, safe for signing and savedInstanceState storage.
     */
    fun buildReplayToken(postingId: Int, effectiveEventId: Long, nonce: String): String {
        val sanitizedNonce = NON_TOKEN_CHAR_RE.replace(nonce.trim(), "")
        val prefix = "p:$postingId:$effectiveEventId:"
        val remaining = (NotificationIntentSigner.MAX_REPLAY_TOKEN_LENGTH - prefix.length).coerceAtLeast(1)
        val trimmedNonce = if (sanitizedNonce.isNotEmpty()) {
            sanitizedNonce.take(remaining)
        } else {
            "0"
        }
        return (prefix + trimmedNonce).take(NotificationIntentSigner.MAX_REPLAY_TOKEN_LENGTH)
    }
}

/**
 * Pure-Kotlin HMAC-SHA256 provenance signer & constant-time verifier for notification deep-link Intents.
 *
 * Prevents external apps from forging notification Intents against exported MainActivity while
 * surviving process death (key persisted in MODE_PRIVATE SharedPreferences) and complying with
 * Android 12+ Notification Trampoline rules (direct Activity PendingIntent).
 */
object NotificationIntentSigner {
    const val HMAC_ALGORITHM = "HmacSHA256"
    const val KEY_LENGTH_BYTES = 32
    const val MAC_HEX_LENGTH = 64
    const val MAX_REPLAY_TOKEN_LENGTH = 64

    private val HEX_LOWER = charArrayOf(
        '0', '1', '2', '3', '4', '5', '6', '7',
        '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'
    )
    private val VALID_REPLAY_TOKEN_RE = Regex("^[A-Za-z0-9:._-]{1,$MAX_REPLAY_TOKEN_LENGTH}$")
    private val VALID_MAC_HEX_RE = Regex("^[0-9a-f]{$MAC_HEX_LENGTH}$")

    fun generateKeyBytes(random: SecureRandom = SecureRandom()): ByteArray {
        val key = ByteArray(KEY_LENGTH_BYTES)
        random.nextBytes(key)
        return key
    }

    fun encodeHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append(HEX_LOWER[(v ushr 4) and 0x0F])
            sb.append(HEX_LOWER[v and 0x0F])
        }
        return sb.toString()
    }

    fun decodeHex(hex: String?): ByteArray? {
        if (hex == null || hex.isEmpty() || (hex.length and 1) != 0) return null
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(hex[i * 2], 16)
            val lo = Character.digit(hex[i * 2 + 1], 16)
            if (hi < 0 || lo < 0) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    fun isValidReplayToken(token: String?): Boolean {
        if (token.isNullOrEmpty() || token.length > MAX_REPLAY_TOKEN_LENGTH) return false
        return VALID_REPLAY_TOKEN_RE.matches(token)
    }

    internal fun buildSigningInput(
        action: String,
        eventId: Long,
        replayToken: String,
        canonicalTarget: String
    ): ByteArray {
        val payload = "v1\u0000${action.length}:$action\u0000$eventId\u0000${replayToken.length}:$replayToken\u0000${canonicalTarget.length}:$canonicalTarget"
        return payload.toByteArray(Charsets.UTF_8)
    }

    private fun computeHmacBytes(
        keyBytes: ByteArray,
        action: String,
        eventId: Long,
        replayToken: String,
        canonicalTarget: String
    ): ByteArray {
        val mac = Mac.getInstance(HMAC_ALGORITHM)
        mac.init(SecretKeySpec(keyBytes, HMAC_ALGORITHM))
        return mac.doFinal(buildSigningInput(action, eventId, replayToken, canonicalTarget))
    }

    fun sign(
        keyBytes: ByteArray,
        action: String = NotificationDeepLinkIds.ACTION_OPEN_NOTIFICATION_DEEPLINK,
        eventId: Long,
        replayToken: String,
        canonicalTarget: String
    ): String {
        require(keyBytes.size == KEY_LENGTH_BYTES) { "HMAC key must be 32 bytes" }
        require(action == NotificationDeepLinkIds.ACTION_OPEN_NOTIFICATION_DEEPLINK) { "Invalid notification action" }
        require(isValidReplayToken(replayToken)) { "Invalid replay token" }
        require(canonicalTarget.isNotEmpty() && canonicalTarget.length <= NotificationDeepLinkValidator.MAX_TARGET_LENGTH) {
            "Invalid canonical target"
        }
        return encodeHex(computeHmacBytes(keyBytes, action, eventId, replayToken, canonicalTarget))
    }

    fun verify(
        keyBytes: ByteArray,
        action: String?,
        eventId: Long,
        replayToken: String?,
        rawTarget: String?,
        canonicalTarget: String?,
        providedMacHex: String?
    ): Boolean {
        if (keyBytes.size != KEY_LENGTH_BYTES) return false
        val cleanAction = action ?: return false
        if (cleanAction != NotificationDeepLinkIds.ACTION_OPEN_NOTIFICATION_DEEPLINK) return false
        val cleanToken = replayToken ?: return false
        if (!isValidReplayToken(cleanToken)) return false
        val cleanRaw = rawTarget ?: return false
        val cleanCanonical = canonicalTarget ?: return false
        if (cleanRaw.isEmpty() || cleanCanonical.isEmpty()) return false
        if (cleanRaw != cleanCanonical) return false
        if (cleanCanonical.length > NotificationDeepLinkValidator.MAX_TARGET_LENGTH) return false
        val cleanMac = providedMacHex ?: return false
        if (!VALID_MAC_HEX_RE.matches(cleanMac)) return false
        val providedBytes = decodeHex(cleanMac) ?: return false
        if (providedBytes.size != KEY_LENGTH_BYTES) return false
        val expectedBytes = try {
            computeHmacBytes(keyBytes, cleanAction, eventId, cleanToken, cleanCanonical)
        } catch (_: Exception) {
            return false
        }
        return MessageDigest.isEqual(expectedBytes, providedBytes)
    }
}

enum class NotificationJsDispatchStatus {
    AWAITING_BOOT,
    PENDING,
    ACCEPTED,
    ACCEPTED_UNAUTHENTICATED,
    REJECTED,
    NO_ROUTER,
    STALE,
    ERROR
}

enum class NotificationPollPhase {
    BOOT_READINESS,
    ROUTER_ACK
}

data class NotificationPollDecision(
    val shouldContinue: Boolean,
    val delayMs: Long = 0L,
    val phase: NotificationPollPhase,
    val timedOut: Boolean = false
)

enum class HealthyHubDocumentProbeStatus {
    HEALTHY_NEW_DOCUMENT,
    PREVIOUS_DOCUMENT,
    UNHEALTHY
}

/**
 * Pure-Kotlin two-phase poll deadline tracker separating:
 *  - Boot readiness (`AWAITING_BOOT`): up to 18_000ms (covers Web `/me` 15s timeout + render margin),
 *    polled at 250ms intervals.
 *  - Router acknowledgement (`PENDING`): up to 5_000ms starting ONLY AFTER boot settles and
 *    `window.__onNotificationDeepLink__(target)` is actually invoked, polled at 100ms intervals.
 *
 * Enforces ticket-scoped phase deadlines BEFORE phase transitions (`AWAITING_BOOT` -> `PENDING`),
 * BEFORE accepting terminal results (`ACCEPTED`, etc.), and independently via `isExpired(nowMs)` /
 * `remainingMs(nowMs)` for MainActivity's watchdog timer.
 */
class NotificationDeepLinkPollBudget(
    val bootStartedAtMs: Long,
    val bootTimeoutMs: Long = NotificationDeepLinkDispatcher.BOOT_READINESS_TIMEOUT_MS,
    val bootPollIntervalMs: Long = NotificationDeepLinkDispatcher.BOOT_POLL_INTERVAL_MS,
    val routerAckTimeoutMs: Long = NotificationDeepLinkDispatcher.ROUTER_ACK_TIMEOUT_MS,
    val routerAckPollIntervalMs: Long = NotificationDeepLinkDispatcher.ROUTER_ACK_POLL_INTERVAL_MS
) {
    var routerInvokedAtMs: Long? = null
        private set

    fun currentPhase(): NotificationPollPhase {
        return if (routerInvokedAtMs != null) {
            NotificationPollPhase.ROUTER_ACK
        } else {
            NotificationPollPhase.BOOT_READINESS
        }
    }

    fun isExpired(nowMs: Long): Boolean {
        val ackStart = routerInvokedAtMs
        return if (ackStart != null) {
            (nowMs - ackStart).coerceAtLeast(0L) >= routerAckTimeoutMs
        } else {
            (nowMs - bootStartedAtMs).coerceAtLeast(0L) >= bootTimeoutMs
        }
    }

    fun remainingMs(nowMs: Long): Long {
        val ackStart = routerInvokedAtMs
        return if (ackStart != null) {
            (routerAckTimeoutMs - (nowMs - ackStart).coerceAtLeast(0L)).coerceAtLeast(0L)
        } else {
            (bootTimeoutMs - (nowMs - bootStartedAtMs).coerceAtLeast(0L)).coerceAtLeast(0L)
        }
    }

    fun evaluate(status: NotificationJsDispatchStatus, nowMs: Long): NotificationPollDecision {
        // Always enforce the currently active phase deadline BEFORE any phase transition
        // (AWAITING_BOOT -> PENDING) or accepting any terminal acknowledgement!
        if (isExpired(nowMs)) {
            return NotificationPollDecision(
                shouldContinue = false,
                delayMs = 0L,
                phase = currentPhase(),
                timedOut = true
            )
        }
        return when (status) {
            NotificationJsDispatchStatus.AWAITING_BOOT -> {
                val elapsed = (nowMs - bootStartedAtMs).coerceAtLeast(0L)
                val remaining = (bootTimeoutMs - elapsed).coerceAtLeast(0L)
                NotificationPollDecision(
                    shouldContinue = true,
                    delayMs = minOf(bootPollIntervalMs, remaining),
                    phase = NotificationPollPhase.BOOT_READINESS,
                    timedOut = false
                )
            }
            NotificationJsDispatchStatus.PENDING -> {
                val started = routerInvokedAtMs ?: nowMs.also { routerInvokedAtMs = it }
                val elapsed = (nowMs - started).coerceAtLeast(0L)
                if (elapsed >= routerAckTimeoutMs) {
                    NotificationPollDecision(
                        shouldContinue = false,
                        delayMs = 0L,
                        phase = NotificationPollPhase.ROUTER_ACK,
                        timedOut = true
                    )
                } else {
                    val remaining = routerAckTimeoutMs - elapsed
                    NotificationPollDecision(
                        shouldContinue = true,
                        delayMs = minOf(routerAckPollIntervalMs, remaining),
                        phase = NotificationPollPhase.ROUTER_ACK,
                        timedOut = false
                    )
                }
            }
            else -> NotificationPollDecision(
                shouldContinue = false,
                delayMs = 0L,
                phase = currentPhase(),
                timedOut = false
            )
        }
    }
}

/**
 * Injection-proof JavaScript document-token stamping, healthy-document probing, dispatch &
 * two-phase bounded async acknowledgement script builder for `window.__onNotificationDeepLink__`.
 *
 * - Uses JSONObject.quote + script-safe escaping; NEVER raw JS string concatenation.
 * - Binds every dispatch & poll to the per-committed-document Symbol nonce
 *   `window[Symbol.for('__orangeHubNotifDocToken__')]`, which survives same-document SPA
 *   `history.replaceState` rewrites while strictly separating two full loads of the same URL.
 * - Always checks genuine post-boot settlement FIRST (returning `awaiting_boot` while `.boot-loader`
 *   is active, without inspecting `sessionStorage` or invoking `window.__onNotificationDeepLink__`).
 * - Never classifies `accepted_unauthenticated` from stale/expired `sessionStorage` alone: requires
 *   visibly rendered settled auth-gate DOM (and never overrides an authenticated shell).
 * - Scopes guest-share error DOM checks (`share-error` / `load-error` / `retry-single-share`)
 *   strictly to confirming a matching `/s/<id>` destination on the current share document, so
 *   tapping `/#tab=photos` or `/s/new` from an expired `/s/old` page invokes the router cleanly.
 * - Handles BOTH synchronous boolean/object returns AND asynchronous Promise settlement
 *   (`.then` / `.catch`) via a Symbol-scoped per-document dispatch slot polled over split
 *   boot-readiness (18s) and router-ack (5s) budgets.
 */
object NotificationDeepLinkDispatcher {
    const val BOOT_READINESS_TIMEOUT_MS = 18_000L
    const val BOOT_POLL_INTERVAL_MS = 250L
    const val ROUTER_ACK_TIMEOUT_MS = 5_000L
    const val ROUTER_ACK_POLL_INTERVAL_MS = 100L
    const val DOC_TOKEN_SYMBOL = "__orangeHubNotifDocToken__"
    private const val DISPATCH_SLOTS_SYMBOL = "${BuildConfig.APPLICATION_ID}.notifDispatchV1"

    private fun quoteForJs(raw: String): String {
        return JSONObject.quote(raw)
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }

    fun buildStampDocTokenScript(docToken: String): String {
        val quotedDocToken = quoteForJs(docToken)
        val docSymKey = quoteForJs(DOC_TOKEN_SYMBOL)
        return "(function(tok){try{window[Symbol.for($docSymKey)]=tok;return 'ok';}catch(_e){return 'error';}})($quotedDocToken)"
    }

    /**
     * Read-only live-document health probe used ONLY when an ambiguous pre-commit main-frame
     * error occurred before `onPageFinished` on a trusted origin (e.g. a late same-URL error from
     * superseded load #1 arriving between load #2's `onPageStarted` and `onPageFinished`).
     *
     * Verifies BOTH:
     * 1. The live JS `window` is NOT the previous document (`window[DOC_TOKEN_SYM] !== previousDocToken`),
     *    returning `'previous_document'` when the old document is still visible so recovery does
     *    not prematurely stamp the old document OR disable recovery for the real replacement commit;
     * 2. The committed document is a genuine Orange Hub app document on `expectedOrigin`
     *    (never `chrome-error://`, never off-origin, and never a generic proxy/HTTP 4xx/5xx page).
     */
    fun buildHealthyHubDocumentProbeScript(
        expectedOrigin: String = OriginGuard.BASE_URL,
        previousDocToken: String? = null
    ): String {
        val quotedOrigin = quoteForJs(expectedOrigin.trimEnd('/'))
        val quotedPrevToken = quoteForJs(previousDocToken.orEmpty())
        val docSymKey = quoteForJs(DOC_TOKEN_SYMBOL)
        return "(function(expOrig,prevTok){try{" +
            "var loc=window.location;" +
            "if(!loc||!loc.href||String(loc.href).indexOf('chrome-error://')===0){return 'unhealthy';}" +
            "if(loc.origin!==expOrig){return 'unhealthy';}" +
            "var docSym=Symbol.for($docSymKey);" +
            "if(prevTok&&window[docSym]===prevTok){return 'previous_document';}" +
            "var doc=document;" +
            "var qs=function(s){return !!(doc&&doc.querySelector&&doc.querySelector(s));};" +
            "var hasRouter=typeof window.__onNotificationDeepLink__==='function';" +
            "var hasBoot=!!(window.__FAMILY_HUB_BOOT__&&typeof window.__FAMILY_HUB_BOOT__==='object');" +
            "var hasShell=qs('#app .boot-loader, #app .topbar, #app .gate-card, #app .detail-page-wrap, .topbar, .gate-card');" +
            "if(hasRouter||(hasBoot&&qs('#app')&&hasShell)){return 'healthy';}" +
            "return 'unhealthy';" +
            "}catch(_e){return 'unhealthy';}})($quotedOrigin,$quotedPrevToken)"
    }

    fun parseHealthyHubDocumentProbeStatus(rawResult: String?): HealthyHubDocumentProbeStatus {
        return when (rawResult?.trim()) {
            "\"healthy\"" -> HealthyHubDocumentProbeStatus.HEALTHY_NEW_DOCUMENT
            "\"previous_document\"" -> HealthyHubDocumentProbeStatus.PREVIOUS_DOCUMENT
            else -> HealthyHubDocumentProbeStatus.UNHEALTHY
        }
    }

    fun parseHealthyHubDocumentProbeResult(rawResult: String?): Boolean {
        return parseHealthyHubDocumentProbeStatus(rawResult) == HealthyHubDocumentProbeStatus.HEALTHY_NEW_DOCUMENT
    }

    fun buildDispatchScript(
        dispatchId: String,
        canonicalPath: String,
        expectedDocToken: String,
        confirmColdStartTarget: Boolean = false
    ): String {
        val quotedId = quoteForJs(dispatchId)
        val quotedTarget = quoteForJs(canonicalPath)
        val quotedDocToken = quoteForJs(expectedDocToken)
        val coldFlag = if (confirmColdStartTarget) "true" else "false"
        val symKey = quoteForJs(DISPATCH_SLOTS_SYMBOL)
        val docSymKey = quoteForJs(DOC_TOKEN_SYMBOL)
        return "(function(id,t,docTok,cold){try{" +
            "var docSym=Symbol.for($docSymKey);" +
            "if(!docTok||window[docSym]!==docTok){return 'stale';}" +
            "var doc=document;" +
            "var sym=Symbol.for($symKey);" +
            "var getSlots=function(){return window[sym]||(window[sym]=Object.create(null));};" +
            "var qs=function(s){return !!(doc&&doc.querySelector&&doc.querySelector(s));};" +
            "var hasBootLoader=function(){return qs('#app .boot-loader, .boot-loader');};" +
            "var hasBootError=function(){return qs('[data-action=\"retry-bootstrap\"]');};" +
            "var hasAuthGateDom=function(){return qs('[data-action=\"android-oauth\"],[data-action=\"web-oauth\"],.gate-card .oauth-btn');};" +
            "var hasTopbar=function(){return qs('.topbar');};" +
            "var hasAuthedShell=function(){return qs('.topbar .nav-tabs,.topbar .user-chip,.bottom-nav');};" +
            "var hasShareLoadError=function(){return qs('.gate-card[data-state=\"load-error\"],[data-action=\"retry-single-share\"]');};" +
            "var hasShareTerminalError=function(){return qs('.gate-card[data-state=\"share-error\"]');};" +
            "var hasShareCardContent=function(){return qs('.detail-page-wrap .detail-card .detail-content')&&qs('.detail-page-wrap .detail-card #detail-stage-slot,.detail-page-wrap .detail-card .detail-title,.detail-page-wrap .detail-card .file-list,.detail-page-wrap .detail-card #unlock-form');};" +
            "var isSettledAuthGateDom=function(){return !hasBootLoader()&&!hasAuthedShell()&&hasAuthGateDom();};" +
            "var isTargetCurrentSharePage=function(){try{" +
            "if(typeof t!=='string'||t.indexOf('/s/')!==0){return false;}" +
            "var loc=window.location;" +
            "if(!loc||loc.pathname!==t){return false;}" +
            "var bootObj=window.__FAMILY_HUB_BOOT__;" +
            "if(bootObj&&bootObj.shareId&&('/s/'+String(bootObj.shareId))!==t){return false;}" +
            "return true;" +
            "}catch(_l){return false;}};" +
            "var isBootSettled=function(){" +
            "if(hasBootLoader()){return false;}" +
            "if(hasBootError()||hasAuthGateDom()||hasShareLoadError()||hasShareTerminalError()){return true;}" +
            "if(hasAuthedShell()){return true;}" +
            "if(hasTopbar()&&hasShareCardContent()){return true;}" +
            "return false;};" +
            "var isPublicShareContentReady=function(){" +
            "if(!cold||hasBootLoader()||hasShareLoadError()||hasShareTerminalError()){return false;}" +
            "if(!hasTopbar()||hasAuthedShell()){return false;}" +
            "return isTargetCurrentSharePage()&&hasShareCardContent();};" +
            "var readPendingRaw=function(){try{return (window.sessionStorage&&window.sessionStorage.getItem('family_hub_pending_deeplink_v1'))||'';}catch(_s){return '';}};" +
            "var hasFreshPendingForTarget=function(prevRaw,nowTs){try{" +
            "var curRaw=readPendingRaw();" +
            "if(!curRaw||curRaw===prevRaw){return false;}" +
            "var rec=JSON.parse(curRaw);" +
            "if(!rec||rec.target!==t){return false;}" +
            "var exp=Number(rec.expiresAt);" +
            "return isFinite(exp)&&exp>nowTs;" +
            "}catch(_s){return false;}};" +
            "var isAcceptedVal=function(v){return v===true||(!!v&&typeof v==='object'&&(v.ok===true||v.accepted===true||v.handled===true));};" +
            "var classify=function(v,prevRaw){" +
            "if(hasBootError()){return 'error';}" +
            "var freshPending=hasFreshPendingForTarget(prevRaw,Date.now());" +
            "var isGuestDeferral=!hasBootLoader()&&!hasAuthedShell()&&!isAcceptedVal(v)&&freshPending;" +
            "if((isSettledAuthGateDom()&&(freshPending||!isAcceptedVal(v)))||isGuestDeferral){return 'accepted_unauthenticated';}" +
            "if(!isAcceptedVal(v)){return 'rejected';}" +
            "if(cold&&isTargetCurrentSharePage()&&!hasAuthedShell()){" +
            "if(hasShareLoadError()){return 'error';}" +
            "if(hasShareTerminalError()){return 'rejected';}}" +
            "return 'accepted';};" +
            "if(hasBootLoader()){getSlots()[id]='awaiting_boot';return 'awaiting_boot';}" +
            "if(!isBootSettled()){" +
            "if(typeof window.__onNotificationDeepLink__!=='function'){return 'no_router';}" +
            "getSlots()[id]='awaiting_boot';return 'awaiting_boot';}" +
            "if(hasBootError()){return 'error';}" +
            "if(isSettledAuthGateDom()){return 'accepted_unauthenticated';}" +
            "if(cold&&isTargetCurrentSharePage()&&!hasAuthedShell()){" +
            "if(hasShareLoadError()){return 'error';}" +
            "if(hasShareTerminalError()){return 'rejected';}" +
            "if(isPublicShareContentReady()){return 'accepted';}}" +
            "if(typeof window.__onNotificationDeepLink__!=='function'){return 'no_router';}" +
            "var prevRaw=readPendingRaw();" +
            "var res=window.__onNotificationDeepLink__(t);" +
            "if(res&&typeof res.then==='function'){" +
            "var slots=getSlots();slots[id]='pending';" +
            "res.then(function(v){if(window[docSym]!==docTok){return;}slots[id]=classify(v,prevRaw);},function(){if(window[docSym]!==docTok){return;}slots[id]='error';});" +
            "return 'pending';}" +
            "return classify(res,prevRaw);" +
            "}catch(_e){return 'error';}})($quotedId,$quotedTarget,$quotedDocToken,$coldFlag)"
    }

    fun buildPollDispatchScript(
        dispatchId: String,
        canonicalPath: String,
        expectedDocToken: String,
        confirmColdStartTarget: Boolean = false
    ): String {
        val quotedId = quoteForJs(dispatchId)
        val quotedTarget = quoteForJs(canonicalPath)
        val quotedDocToken = quoteForJs(expectedDocToken)
        val coldFlag = if (confirmColdStartTarget) "true" else "false"
        val symKey = quoteForJs(DISPATCH_SLOTS_SYMBOL)
        val docSymKey = quoteForJs(DOC_TOKEN_SYMBOL)
        return "(function(id,t,docTok,cold){try{" +
            "var docSym=Symbol.for($docSymKey);" +
            "if(!docTok||window[docSym]!==docTok){return 'stale';}" +
            "var sym=Symbol.for($symKey);" +
            "var slots=window[sym];" +
            "if(!slots||!(id in slots)){return 'stale';}" +
            "var cur=slots[id];" +
            "if(cur==='pending'){return 'pending';}" +
            "var doc=document;" +
            "var qs=function(s){return !!(doc&&doc.querySelector&&doc.querySelector(s));};" +
            "var hasBootLoader=function(){return qs('#app .boot-loader, .boot-loader');};" +
            "var hasBootError=function(){return qs('[data-action=\"retry-bootstrap\"]');};" +
            "var hasAuthGateDom=function(){return qs('[data-action=\"android-oauth\"],[data-action=\"web-oauth\"],.gate-card .oauth-btn');};" +
            "var hasTopbar=function(){return qs('.topbar');};" +
            "var hasAuthedShell=function(){return qs('.topbar .nav-tabs,.topbar .user-chip,.bottom-nav');};" +
            "var hasShareLoadError=function(){return qs('.gate-card[data-state=\"load-error\"],[data-action=\"retry-single-share\"]');};" +
            "var hasShareTerminalError=function(){return qs('.gate-card[data-state=\"share-error\"]');};" +
            "var hasShareCardContent=function(){return qs('.detail-page-wrap .detail-card .detail-content')&&qs('.detail-page-wrap .detail-card #detail-stage-slot,.detail-page-wrap .detail-card .detail-title,.detail-page-wrap .detail-card .file-list,.detail-page-wrap .detail-card #unlock-form');};" +
            "var isSettledAuthGateDom=function(){return !hasBootLoader()&&!hasAuthedShell()&&hasAuthGateDom();};" +
            "var isTargetCurrentSharePage=function(){try{" +
            "if(typeof t!=='string'||t.indexOf('/s/')!==0){return false;}" +
            "var loc=window.location;" +
            "if(!loc||loc.pathname!==t){return false;}" +
            "var bootObj=window.__FAMILY_HUB_BOOT__;" +
            "if(bootObj&&bootObj.shareId&&('/s/'+String(bootObj.shareId))!==t){return false;}" +
            "return true;" +
            "}catch(_l){return false;}};" +
            "var isBootSettled=function(){" +
            "if(hasBootLoader()){return false;}" +
            "if(hasBootError()||hasAuthGateDom()||hasShareLoadError()||hasShareTerminalError()){return true;}" +
            "if(hasAuthedShell()){return true;}" +
            "if(hasTopbar()&&hasShareCardContent()){return true;}" +
            "return false;};" +
            "var isPublicShareContentReady=function(){" +
            "if(!cold||hasBootLoader()||hasShareLoadError()||hasShareTerminalError()){return false;}" +
            "if(!hasTopbar()||hasAuthedShell()){return false;}" +
            "return isTargetCurrentSharePage()&&hasShareCardContent();};" +
            "var readPendingRaw=function(){try{return (window.sessionStorage&&window.sessionStorage.getItem('family_hub_pending_deeplink_v1'))||'';}catch(_s){return '';}};" +
            "var hasFreshPendingForTarget=function(prevRaw,nowTs){try{" +
            "var curRaw=readPendingRaw();" +
            "if(!curRaw||curRaw===prevRaw){return false;}" +
            "var rec=JSON.parse(curRaw);" +
            "if(!rec||rec.target!==t){return false;}" +
            "var exp=Number(rec.expiresAt);" +
            "return isFinite(exp)&&exp>nowTs;" +
            "}catch(_s){return false;}};" +
            "var isAcceptedVal=function(v){return v===true||(!!v&&typeof v==='object'&&(v.ok===true||v.accepted===true||v.handled===true));};" +
            "var classify=function(v,prevRaw){" +
            "if(hasBootError()){return 'error';}" +
            "var freshPending=hasFreshPendingForTarget(prevRaw,Date.now());" +
            "var isGuestDeferral=!hasBootLoader()&&!hasAuthedShell()&&!isAcceptedVal(v)&&freshPending;" +
            "if((isSettledAuthGateDom()&&(freshPending||!isAcceptedVal(v)))||isGuestDeferral){return 'accepted_unauthenticated';}" +
            "if(!isAcceptedVal(v)){return 'rejected';}" +
            "if(cold&&isTargetCurrentSharePage()&&!hasAuthedShell()){" +
            "if(hasShareLoadError()){return 'error';}" +
            "if(hasShareTerminalError()){return 'rejected';}}" +
            "return 'accepted';};" +
            "if(cur==='awaiting_boot'){" +
            "if(hasBootLoader()){return 'awaiting_boot';}" +
            "if(!isBootSettled()){" +
            "if(typeof window.__onNotificationDeepLink__!=='function'){delete slots[id];return 'no_router';}" +
            "return 'awaiting_boot';}" +
            "if(hasBootError()){delete slots[id];return 'error';}" +
            "if(isSettledAuthGateDom()){delete slots[id];return 'accepted_unauthenticated';}" +
            "if(cold&&isTargetCurrentSharePage()&&!hasAuthedShell()){" +
            "if(hasShareLoadError()){delete slots[id];return 'error';}" +
            "if(hasShareTerminalError()){delete slots[id];return 'rejected';}" +
            "if(isPublicShareContentReady()){delete slots[id];return 'accepted';}}" +
            "if(typeof window.__onNotificationDeepLink__!=='function'){delete slots[id];return 'no_router';}" +
            "var prevRaw=readPendingRaw();" +
            "var res=window.__onNotificationDeepLink__(t);" +
            "if(res&&typeof res.then==='function'){" +
            "slots[id]='pending';" +
            "res.then(function(v){if(window[docSym]!==docTok){return;}slots[id]=classify(v,prevRaw);},function(){if(window[docSym]!==docTok){return;}slots[id]='error';});" +
            "return 'pending';}" +
            "delete slots[id];" +
            "return classify(res,prevRaw);}" +
            "delete slots[id];return cur;" +
            "}catch(_e){return 'error';}})($quotedId,$quotedTarget,$quotedDocToken,$coldFlag)"
    }

    fun parseJsDispatchResult(rawResult: String?): NotificationJsDispatchStatus {
        return when (rawResult?.trim()) {
            "\"awaiting_boot\"" -> NotificationJsDispatchStatus.AWAITING_BOOT
            "\"pending\"" -> NotificationJsDispatchStatus.PENDING
            "\"accepted\"" -> NotificationJsDispatchStatus.ACCEPTED
            "\"accepted_unauthenticated\"" -> NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED
            "\"rejected\"" -> NotificationJsDispatchStatus.REJECTED
            "\"no_router\"" -> NotificationJsDispatchStatus.NO_ROUTER
            "\"stale\"" -> NotificationJsDispatchStatus.STALE
            "\"error\"" -> NotificationJsDispatchStatus.ERROR
            else -> NotificationJsDispatchStatus.ERROR
        }
    }
}

enum class NotificationDispatchActionType {
    NONE,
    DISPATCH_TO_WEBVIEW,
    OPEN_CUSTOM_TAB,
    QUEUE_PENDING_AND_LOAD_TARGET,
    QUEUE_PENDING_AND_LOAD_BASE,
    QUEUE_PENDING_WAIT_FOR_PAGE
}

data class NotificationDispatchDecision(
    val action: NotificationDispatchActionType,
    val target: ValidatedNotificationTarget? = null,
    val loadUrl: String? = null
)

data class PendingJsDispatch(
    val generation: Long,
    val mainFrameLoadId: Long,
    val dispatchSeq: Long,
    val dispatchId: String,
    val expectedDocToken: String,
    val target: ValidatedNotificationTarget,
    val confirmRouterOnly: Boolean = false,
    val expectedDocumentKey: String
)

enum class NotificationJsCallbackAction {
    CONTINUE_POLLING,
    DISCARD_STALE,
    COMPLETED,
    DEFER_UNAUTHENTICATED,
    FALLBACK_LOAD_URL,
    KEEP_PENDING_ON_REJECTED,
    KEEP_PENDING_ON_ERROR
}

data class NotificationJsCallbackOutcome(
    val action: NotificationJsCallbackAction,
    val target: ValidatedNotificationTarget? = null,
    val pollDelayMs: Long = 0L,
    val pollPhase: NotificationPollPhase? = null
)

data class DeferredOAuthDeepLinkRecord(
    val canonicalTarget: String,
    val replayToken: String,
    val savedAtMs: Long,
    val loginAttemptId: String,
    val deliveryAttempts: Int = 0
)

interface DeferredOAuthTargetStore {
    fun save(record: DeferredOAuthDeepLinkRecord): Boolean
    fun load(): DeferredOAuthDeepLinkRecord?
    fun clear(): Boolean
}

data class NotificationDeepLinkSavedState(
    val pendingTargetPath: String?,
    val consumedTokens: List<String>,
    val mobileOAuthInFlight: Boolean = false,
    val loginAttemptId: String? = null,
    val pendingIsAuthDeferred: Boolean = false,
    val pendingSavedAtMs: Long = 0L
)

/**
 * Pure-Kotlin lifecycle controller for MainActivity notification deep-link delivery:
 *  - HMAC-SHA256 provenance verification & strict ACTION_OPEN_NOTIFICATION_DEEPLINK gating
 *  - Strictly bounded replay cache (<= 64-char ASCII tokens, <= 32 entries, <= 2048 UTF-8 bytes)
 *  - True end-to-end post-boot router acknowledgement (sync boolean/object OR async Promise) + NO_ROUTER pending preservation
 *  - Per-committed-document nonce token + monotonic activeMainFrameLoadId + SPA history.replaceState compatibility
 *  - NotificationPrefs as the single authoritative source for deferred OAuth targets (TTL, pendingAwaitingAuth preservation, full cancel/logout cleanup)
 *  - Hosted `/a/<slug>/` artifact routing outside privileged WebView (Codex B1)
 */
class NotificationDeepLinkController(
    private val baseOrigin: String = OriginGuard.BASE_URL,
    private val maxConsumedTokens: Int = DEFAULT_MAX_CONSUMED_TOKENS,
    private val maxConsumedTokensBytes: Int = DEFAULT_MAX_CONSUMED_TOKENS_BYTES,
    private val deferredStore: DeferredOAuthTargetStore? = null,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val deferredTtlMs: Long = DEFERRED_OAUTH_TTL_MS,
    private val loginAttemptIdGenerator: () -> String = { "oauth-${UUID.randomUUID()}" },
    private val docTokenGenerator: () -> String = { "doc-${UUID.randomUUID()}" },
    private val monotonicClockMs: () -> Long = clockMs
) {
    companion object {
        const val DEFAULT_MAX_CONSUMED_TOKENS = 32
        const val DEFAULT_MAX_CONSUMED_TOKENS_BYTES = 2048
        const val DEFERRED_OAUTH_TTL_MS = 10L * 60L * 1000L
        const val MAX_DEFERRED_FUTURE_SKEW_MS = 60L * 1000L
        const val MAX_LOGIN_ATTEMPT_ID_LENGTH = 64
        const val MAX_DEFERRED_RECORD_JSON_BYTES = 1024
        const val MAX_DEFERRED_DELIVERY_ATTEMPTS = 3
        const val MAX_NO_ROUTER_FALLBACK_ATTEMPTS = 1

        private val VALID_LOGIN_ATTEMPT_ID_RE = Regex("^[A-Za-z0-9:._-]{1,$MAX_LOGIN_ATTEMPT_ID_LENGTH}$")

        private fun defaultPort(scheme: String): Int = when (scheme) {
            "https" -> 443
            "http" -> 80
            else -> -1
        }

        fun isValidLoginAttemptId(raw: String?): Boolean {
            if (raw.isNullOrEmpty() || raw.length > MAX_LOGIN_ATTEMPT_ID_LENGTH) return false
            return VALID_LOGIN_ATTEMPT_ID_RE.matches(raw)
        }

        fun isValidDeferredRecord(
            record: DeferredOAuthDeepLinkRecord?,
            nowMs: Long,
            baseOrigin: String = OriginGuard.BASE_URL,
            ttlMs: Long = DEFERRED_OAUTH_TTL_MS
        ): Boolean {
            if (record == null) return false
            if (!NotificationIntentSigner.isValidReplayToken(record.replayToken)) return false
            if (!isValidLoginAttemptId(record.loginAttemptId)) return false
            if (record.savedAtMs <= 0L) return false
            if (nowMs - record.savedAtMs > ttlMs) return false
            if (record.savedAtMs > nowMs + MAX_DEFERRED_FUTURE_SKEW_MS) return false
            if (record.deliveryAttempts !in 0..MAX_DEFERRED_DELIVERY_ATTEMPTS) return false
            val validated = NotificationDeepLinkValidator.validate(record.canonicalTarget, baseOrigin)
            if (!validated.valid || validated.kind == NotificationTargetKind.ARTIFACT) return false
            if (validated.canonicalPath == "/" || validated.canonicalPath != record.canonicalTarget) return false
            return validated.canonicalPath.length <= NotificationDeepLinkValidator.MAX_TARGET_LENGTH
        }

        fun isAuthOrOAuthUrl(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank()) return false
            val trimmed = rawUrl.trim()
            val noFrag = trimmed.substringBefore('#')
            val head = noFrag.substringBefore('?')
            return try {
                val uri = URI(head)
                val path = uri.rawPath.orEmpty().lowercase(Locale.ROOT)
                path.startsWith("/api/") ||
                    path == "/auth" || path.startsWith("/auth/") ||
                    path == "/login" || path.startsWith("/login/") ||
                    path == "/oauth" || path.startsWith("/oauth/")
            } catch (_: Exception) {
                false
            }
        }

        /**
         * Returns true ONLY for expected post-auth Hub UI destinations:
         * strictly trusted same-origin UI route (/, /#..., /?..., /s/..., /family, /store),
         * NEVER /auth/..., /login..., /oauth/..., /api/..., /a/..., or external origins.
         */
        fun isExpectedPostAuthDestination(
            rawUrl: String?,
            baseOrigin: String = OriginGuard.BASE_URL,
            isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
        ): Boolean {
            if (rawUrl.isNullOrBlank()) return false
            if (!isSameOrigin(rawUrl, baseOrigin)) return false
            if (isAuthOrOAuthUrl(rawUrl)) return false
            return isTrustedUiUrl(rawUrl)
        }

        /**
         * Returns a canonical document identity key (`scheme://host:effectivePort/path[?query]`),
         * stripping only `#fragment` so SPA hash changes stay on the same document while different
         * paths, queries, hosts, ports, or schemes never alias.
         */
        fun canonicalDocumentKey(rawUrl: String?): String? {
            if (rawUrl.isNullOrBlank()) return null
            val trimmed = rawUrl.trim()
            val noFrag = trimmed.substringBefore('#')
            val qIdx = noFrag.indexOf('?')
            val head = if (qIdx >= 0) noFrag.substring(0, qIdx) else noFrag
            val query = if (qIdx >= 0) noFrag.substring(qIdx + 1) else ""
            return try {
                val uri = URI(head)
                val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
                if (scheme != "https" && scheme != "http") return null
                if (uri.isOpaque) return null
                val host = uri.host?.lowercase(Locale.ROOT) ?: return null
                if (host.isEmpty()) return null
                val port = if (uri.port != -1) uri.port else defaultPort(scheme)
                if (port <= 0) return null
                val path = uri.rawPath.orEmpty().ifEmpty { "/" }
                val qPart = if (query.isNotEmpty()) "?$query" else ""
                "$scheme://$host:$port$path$qPart"
            } catch (_: Exception) {
                null
            }
        }

        fun canonicalOriginKey(rawUrl: String?): String? {
            if (rawUrl.isNullOrBlank()) return null
            val head = rawUrl.trim().substringBefore('#').substringBefore('?')
            return try {
                val uri = URI(head)
                val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
                if (scheme != "https" && scheme != "http") return null
                if (uri.isOpaque) return null
                val host = uri.host?.lowercase(Locale.ROOT) ?: return null
                if (host.isEmpty()) return null
                val port = if (uri.port != -1) uri.port else defaultPort(scheme)
                if (port <= 0) return null
                "$scheme://$host:$port"
            } catch (_: Exception) {
                null
            }
        }

        private fun rawPathOf(rawUrl: String?): String? {
            if (rawUrl.isNullOrBlank()) return null
            val head = rawUrl.trim().substringBefore('#').substringBefore('?')
            return try {
                URI(head).rawPath.orEmpty().ifEmpty { "/" }
            } catch (_: Exception) {
                null
            }
        }

        fun isSameDocument(urlA: String?, urlB: String?): Boolean {
            val keyA = canonicalDocumentKey(urlA) ?: return false
            val keyB = canonicalDocumentKey(urlB) ?: return false
            return keyA == keyB
        }

        fun isSameOrigin(urlA: String?, urlB: String?): Boolean {
            val origA = canonicalOriginKey(urlA) ?: return false
            val origB = canonicalOriginKey(urlB) ?: return false
            return origA == origB
        }

        fun isSameDocumentFragmentChange(currentUrl: String?, nextUrl: String?): Boolean {
            if (currentUrl.isNullOrBlank() || nextUrl.isNullOrBlank()) return false
            if (nextUrl.indexOf('#') < 0) return false
            return isSameDocument(currentUrl, nextUrl)
        }

        /**
         * Returns true ONLY for expected same-origin server redirect transitions (e.g. OAuth
         * exchange `/api/family/mobile/exchange?code=...` -> expected Hub UI destination or another
         * auth hop, or alias `/share/:id` -> `/s/:id`, `/family`|`/store` -> `/`).
         * Arbitrary stale documents (e.g. `/s/old` when activeLoadUrl is `/s/new`, or `/a/...`)
         * return false.
         */
        fun isAllowedRedirectTransition(
            fromUrl: String?,
            toUrl: String?,
            baseOrigin: String = OriginGuard.BASE_URL,
            isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
        ): Boolean {
            if (!isSameOrigin(fromUrl, toUrl) || !isSameOrigin(toUrl, baseOrigin)) return false
            if (isAuthOrOAuthUrl(fromUrl)) {
                return isExpectedPostAuthDestination(toUrl, baseOrigin, isTrustedUiUrl) || isAuthOrOAuthUrl(toUrl)
            }
            val fromPath = rawPathOf(fromUrl) ?: return false
            val toPath = rawPathOf(toUrl) ?: return false
            if (fromPath.startsWith("/share/") && toPath == "/s/${fromPath.removePrefix("/share/")}") {
                return true
            }
            if ((fromPath == "/family" || fromPath == "/store") && toPath == "/") {
                return true
            }
            return false
        }
    }

    private var pendingTarget: ValidatedNotificationTarget? = null
    private var pendingReplayToken: String? = null
    private var pendingSavedAtMs: Long = 0L
    private var pendingDeferredSavedAtMs: Long = 0L
    private var pendingLoadedViaInitialUrl: Boolean = false
    private var pendingAwaitingAuth: Boolean = false
    private var fallbackAttemptsForPending: Int = 0
    private var deferredRecord: DeferredOAuthDeepLinkRecord? = null

    private val consumedTokens = LinkedHashSet<String>()
    private var consumedTokensUtf8Bytes: Int = 0

    private var navigationGeneration: Long = 0L
    private var activeMainFrameLoadId: Long = 0L
    private var activeLoadCommitted: Boolean = false
    private var failedNavigationGeneration: Long = -1L
    private var ambiguousPreCommitErrorOnActiveGen: Boolean = false
    private var oauthCallbackInterruptedByPreCommitError: Boolean = false
    private var prevActiveUrlBeforePreCommitFinish: String? = null
    private var activeLoadUrl: String? = null
    private var committedDocumentUrl: String? = null
    private var committedDocToken: String? = null
    private var previousCommittedDocToken: String? = null
    private var dispatchSeq: Long = 0L
    private var inFlightDispatch: PendingJsDispatch? = null
    private var inFlightPollBudget: NotificationDeepLinkPollBudget? = null

    private var mobileOAuthInFlight: Boolean = false
    private var mobileOAuthCallbackActive: Boolean = false
    private var lastAuthNavigationObserved: Boolean = false
    private var activeLoginAttemptId: String? = null

    fun peekPendingTarget(): ValidatedNotificationTarget? = pendingTarget

    fun peekDeferredOAuthRecord(): DeferredOAuthDeepLinkRecord? = deferredRecord

    fun currentNavigationGeneration(): Long = navigationGeneration

    fun currentMainFrameLoadId(): Long = activeMainFrameLoadId

    fun currentDispatchSeq(): Long = dispatchSeq

    fun currentActiveLoadUrl(): String? = activeLoadUrl

    fun currentCommittedDocumentUrl(): String? = committedDocumentUrl

    fun currentCommittedDocToken(): String? = committedDocToken

    fun previousCommittedDocToken(): String? = previousCommittedDocToken

    fun isCurrentNavigationFailed(): Boolean = failedNavigationGeneration == navigationGeneration

    fun isMobileOAuthInFlight(): Boolean = mobileOAuthInFlight

    fun isMobileOAuthCallbackActive(): Boolean = mobileOAuthCallbackActive

    fun isPendingAwaitingAuth(): Boolean = pendingAwaitingAuth

    fun consumedTokenCount(): Int = consumedTokens.size

    fun consumedTokensByteSize(): Int = consumedTokensUtf8Bytes

    fun hasConsumedToken(token: String?): Boolean {
        val clean = token?.trim().orEmpty()
        return NotificationIntentSigner.isValidReplayToken(clean) && consumedTokens.contains(clean)
    }

    fun isTicketStillActive(ticket: PendingJsDispatch): Boolean {
        if (mobileOAuthInFlight || mobileOAuthCallbackActive || isCurrentNavigationFailed()) return false
        val active = inFlightDispatch ?: return false
        val currentToken = committedDocToken ?: return false
        return active.generation == ticket.generation &&
            active.mainFrameLoadId == ticket.mainFrameLoadId &&
            active.dispatchSeq == ticket.dispatchSeq &&
            active.expectedDocToken == ticket.expectedDocToken &&
            ticket.generation == navigationGeneration &&
            ticket.mainFrameLoadId == activeMainFrameLoadId &&
            ticket.dispatchSeq == dispatchSeq &&
            ticket.expectedDocToken == currentToken
    }

    private fun newLoginAttemptId(): String {
        val raw = loginAttemptIdGenerator().trim()
        return if (isValidLoginAttemptId(raw)) {
            raw
        } else {
            "oauth-${UUID.randomUUID()}".take(MAX_LOGIN_ATTEMPT_ID_LENGTH)
        }
    }

    private fun newDocToken(): String {
        val suffix = docTokenGenerator().trim().ifEmpty { UUID.randomUUID().toString() }
        return "d${activeMainFrameLoadId}_${navigationGeneration}_$suffix"
    }

    private fun isTimestampWithinDeferredTtl(savedAtMs: Long, nowMs: Long): Boolean {
        if (savedAtMs <= 0L) return false
        if (nowMs - savedAtMs > deferredTtlMs) return false
        if (savedAtMs > nowMs + MAX_DEFERRED_FUTURE_SKEW_MS) return false
        return true
    }

    private fun persistDeferredOAuthRecord(
        target: ValidatedNotificationTarget,
        token: String?,
        preserveAttempts: Boolean,
        nowMs: Long = clockMs()
    ): Boolean {
        if (target.kind == NotificationTargetKind.ARTIFACT || target.canonicalPath == "/") return false
        val existing = deferredRecord
        val cleanToken = when {
            NotificationIntentSigner.isValidReplayToken(token) -> token!!
            existing != null && NotificationIntentSigner.isValidReplayToken(existing.replayToken) -> existing.replayToken
            else -> "p:0:0:deferred"
        }
        // Preserve original savedAtMs ONLY for the SAME tap identity (matching replayToken + path).
        // A genuinely new signed tap (distinct replayToken) for the same path gets its own fresh
        // timestamp and attempt budget instead of inheriting an older/expired tap's TTL!
        val isSameTapAsExisting = existing != null &&
            existing.canonicalTarget == target.canonicalPath &&
            existing.replayToken == cleanToken
        val isSameTapAsPending = pendingTarget?.canonicalPath == target.canonicalPath &&
            (pendingReplayToken == null || pendingReplayToken == cleanToken)
        val originalSavedAt = when {
            isSameTapAsExisting -> existing!!.savedAtMs
            isSameTapAsPending && pendingDeferredSavedAtMs > 0L -> pendingDeferredSavedAtMs
            isSameTapAsPending && pendingSavedAtMs > 0L -> pendingSavedAtMs
            else -> 0L
        }
        if (originalSavedAt > 0L && !isTimestampWithinDeferredTtl(originalSavedAt, nowMs)) {
            clearPendingAndDeferred()
            return false
        }
        val savedAt = if (originalSavedAt > 0L) originalSavedAt else nowMs
        val attemptId = when {
            isValidLoginAttemptId(activeLoginAttemptId) -> activeLoginAttemptId!!
            existing != null && isValidLoginAttemptId(existing.loginAttemptId) -> existing.loginAttemptId
            else -> newLoginAttemptId().also { activeLoginAttemptId = it }
        }
        val attempts = if (preserveAttempts && isSameTapAsExisting) {
            existing!!.deliveryAttempts
        } else {
            0
        }
        val rec = DeferredOAuthDeepLinkRecord(
            canonicalTarget = target.canonicalPath,
            replayToken = cleanToken,
            savedAtMs = savedAt,
            loginAttemptId = attemptId,
            deliveryAttempts = attempts
        )
        if (!isValidDeferredRecord(rec, nowMs, baseOrigin, deferredTtlMs)) {
            clearPendingAndDeferred()
            return false
        }
        pendingDeferredSavedAtMs = savedAt
        deferredRecord = rec
        deferredStore?.save(rec)
        return true
    }

    private fun pruneExpiredDeferredRecordIfNeeded(nowMs: Long = clockMs()) {
        val rec = deferredRecord
        val recExpired = rec != null && !isValidDeferredRecord(rec, nowMs, baseOrigin, deferredTtlMs)
        val parkedTimestamp = when {
            pendingDeferredSavedAtMs > 0L -> pendingDeferredSavedAtMs
            pendingAwaitingAuth && pendingSavedAtMs > 0L -> pendingSavedAtMs
            else -> 0L
        }
        val parkedExpired = parkedTimestamp > 0L && !isTimestampWithinDeferredTtl(parkedTimestamp, nowMs)
        if (recExpired || parkedExpired) {
            val expiredTarget = rec?.canonicalTarget
            deferredRecord = null
            deferredStore?.clear()
            if (parkedExpired || pendingAwaitingAuth || (expiredTarget != null && pendingTarget?.canonicalPath == expiredTarget)) {
                pendingTarget = null
                pendingReplayToken = null
                pendingSavedAtMs = 0L
                pendingDeferredSavedAtMs = 0L
                pendingLoadedViaInitialUrl = false
                pendingAwaitingAuth = false
                fallbackAttemptsForPending = 0
                inFlightDispatch = null
                inFlightPollBudget = null
            }
        }
    }

    private fun clearDeferredRecordOnly() {
        deferredRecord = null
        pendingDeferredSavedAtMs = 0L
        deferredStore?.clear()
    }

    private fun clearPendingAndDeferred() {
        pendingTarget = null
        pendingReplayToken = null
        pendingSavedAtMs = 0L
        pendingDeferredSavedAtMs = 0L
        pendingLoadedViaInitialUrl = false
        pendingAwaitingAuth = false
        fallbackAttemptsForPending = 0
        inFlightDispatch = null
        inFlightPollBudget = null
        clearDeferredRecordOnly()
    }

    private fun recordConsumedToken(token: String) {
        if (!NotificationIntentSigner.isValidReplayToken(token)) return
        val tokenBytes = token.toByteArray(Charsets.UTF_8).size
        if (tokenBytes > maxConsumedTokensBytes) return

        if (consumedTokens.remove(token)) {
            consumedTokensUtf8Bytes -= tokenBytes
        }
        while (consumedTokens.isNotEmpty() &&
            (consumedTokens.size >= maxConsumedTokens || consumedTokensUtf8Bytes + tokenBytes > maxConsumedTokensBytes)
        ) {
            val oldest = consumedTokens.iterator().next()
            consumedTokens.remove(oldest)
            consumedTokensUtf8Bytes -= oldest.toByteArray(Charsets.UTF_8).size
        }
        if (consumedTokens.size < maxConsumedTokens && consumedTokensUtf8Bytes + tokenBytes <= maxConsumedTokensBytes) {
            consumedTokens.add(token)
            consumedTokensUtf8Bytes += tokenBytes
        }
    }

    private fun isErrorCorrelatedWithActiveLoad(requestUrl: String?, liveWebViewUrl: String?): Boolean {
        if (requestUrl.isNullOrBlank()) return false
        // If the active main-frame load already committed cleanly, any late error belongs to a superseded load!
        if (activeLoadCommitted) return false
        val active = activeLoadUrl
        if (active == null) {
            val committed = committedDocumentUrl
            if (committed != null && !isSameDocument(requestUrl, committed)) {
                return false
            }
            return liveWebViewUrl.isNullOrBlank() || isSameDocument(requestUrl, liveWebViewUrl)
        }
        if (isSameDocument(requestUrl, active)) {
            // Reconcile against liveWebViewUrl: if WebView already moved to a newer unrelated
            // document that does not match active, do not fail the newer document.
            return true
        }
        // Allow server-redirected OAuth error when liveWebViewUrl already advanced to the erroring requestUrl
        if (isAuthOrOAuthUrl(active) && isSameOrigin(requestUrl, active) && isSameDocument(requestUrl, liveWebViewUrl)) {
            return true
        }
        return false
    }

    fun beginNavigation(targetUrl: String? = null): Long {
        navigationGeneration += 1L
        activeMainFrameLoadId += 1L
        activeLoadCommitted = false
        ambiguousPreCommitErrorOnActiveGen = false
        oauthCallbackInterruptedByPreCommitError = false
        prevActiveUrlBeforePreCommitFinish = null
        if (committedDocToken != null) {
            previousCommittedDocToken = committedDocToken
        }
        committedDocToken = null
        inFlightDispatch = null
        inFlightPollBudget = null
        if (!targetUrl.isNullOrBlank()) {
            val trimmed = targetUrl.trim()
            activeLoadUrl = trimmed
            if (isAuthOrOAuthUrl(trimmed)) {
                lastAuthNavigationObserved = true
            }
        }
        return navigationGeneration
    }

    /**
     * Records a main-frame transport error ONLY when `requestUrl` correlates with the active
     * uncommitted main-frame load. Stale errors from superseded loads are rejected (returns false)
     * and NEVER poison the current navigationGeneration.
     */
    fun onMainFrameTransportError(requestUrl: String?, liveWebViewUrl: String? = null): Boolean {
        if (!isErrorCorrelatedWithActiveLoad(requestUrl, liveWebViewUrl)) {
            return false
        }
        failedNavigationGeneration = navigationGeneration
        ambiguousPreCommitErrorOnActiveGen = true
        committedDocToken = null
        activeLoadCommitted = false
        inFlightDispatch = null
        inFlightPollBudget = null
        if (mobileOAuthCallbackActive) {
            oauthCallbackInterruptedByPreCommitError = true
            mobileOAuthInFlight = false
            mobileOAuthCallbackActive = false
            lastAuthNavigationObserved = false
            if (deferredRecord != null) {
                pendingAwaitingAuth = true
            }
        }
        return true
    }

    /**
     * Records a main-frame HTTP >= 400 error ONLY when `requestUrl` correlates with the active
     * uncommitted main-frame load. Stale HTTP errors from superseded loads are rejected (returns false).
     */
    fun onMainFrameHttpError(
        statusCode: Int,
        requestUrl: String?,
        liveWebViewUrl: String? = null
    ): Boolean {
        if (statusCode < 400) return false
        if (!isErrorCorrelatedWithActiveLoad(requestUrl, liveWebViewUrl)) {
            return false
        }
        failedNavigationGeneration = navigationGeneration
        ambiguousPreCommitErrorOnActiveGen = true
        committedDocToken = null
        activeLoadCommitted = false
        inFlightDispatch = null
        inFlightPollBudget = null
        if (mobileOAuthCallbackActive) {
            oauthCallbackInterruptedByPreCommitError = true
            mobileOAuthInFlight = false
            mobileOAuthCallbackActive = false
            lastAuthNavigationObserved = false
            if (deferredRecord != null) {
                pendingAwaitingAuth = true
            }
        }
        return true
    }

    fun onMobileOAuthStarted(nowMs: Long = clockMs()) {
        // R5 / R4-Major-1: Prune expired deferred/parked targets BEFORE starting OAuth so an
        // expired foreground-parked target can NEVER be persisted, renewed, or delivered.
        pruneExpiredDeferredRecordIfNeeded(nowMs)
        mobileOAuthInFlight = true
        mobileOAuthCallbackActive = false
        lastAuthNavigationObserved = true
        if (!isValidLoginAttemptId(activeLoginAttemptId)) {
            activeLoginAttemptId = newLoginAttemptId()
        }
        val pending = pendingTarget
        if (pending != null && pending.kind != NotificationTargetKind.ARTIFACT && pending.canonicalPath != "/") {
            if (persistDeferredOAuthRecord(pending, pendingReplayToken, preserveAttempts = false, nowMs = nowMs)) {
                pendingAwaitingAuth = true
            }
        }
        // Invalidate any in-flight JS dispatch without discarding committedDocToken,
        // since opening a Custom Tab does not navigate or reload the underlying WebView.
        navigationGeneration += 1L
        inFlightDispatch = null
        inFlightPollBudget = null
    }

    fun onMobileOAuthCallbackReceived(nowMs: Long = clockMs()) {
        mobileOAuthInFlight = true
        mobileOAuthCallbackActive = true
        lastAuthNavigationObserved = true
        pruneExpiredDeferredRecordIfNeeded(nowMs)
        if (pendingTarget == null) {
            hydrateDeferredRecordFromStore(unlockForAuthCallback = true, nowMs = nowMs)
        } else {
            pendingAwaitingAuth = false
        }
        navigationGeneration += 1L
        inFlightDispatch = null
        inFlightPollBudget = null
    }

    /**
     * Explicit OAuth cancellation (returning from Custom Tab without familyhub://auth-callback,
     * empty callback code, or Custom Tab launch failure): clears BOTH in-memory state AND
     * persisted NotificationPrefs deferred OAuth record so stale targets can never survive cancel.
     */
    fun onMobileOAuthCancelled() {
        mobileOAuthInFlight = false
        mobileOAuthCallbackActive = false
        oauthCallbackInterruptedByPreCommitError = false
        lastAuthNavigationObserved = false
        activeLoginAttemptId = null
        clearPendingAndDeferred()
    }

    fun onLogoutOrAccountChanged() {
        mobileOAuthInFlight = false
        mobileOAuthCallbackActive = false
        oauthCallbackInterruptedByPreCommitError = false
        lastAuthNavigationObserved = false
        activeLoginAttemptId = null
        clearPendingAndDeferred()
    }

    fun onExplicitNonNotificationNavigation() {
        if (pendingAwaitingAuth || deferredRecord != null) {
            clearPendingAndDeferred()
        }
    }

    /**
     * Called from MainActivity.onResume().
     * Note Android lifecycle order: onNewIntent(familyhub://auth-callback) runs BEFORE onResume().
     * Therefore when mobileOAuthCallbackActive is true we MUST NOT clear mobileOAuthInFlight here;
     * when mobileOAuthInFlight is true WITHOUT mobileOAuthCallbackActive, the user cancelled the
     * Custom Tab without completing OAuth — clear BOTH in-memory state AND persisted NotificationPrefs!
     * Returns true when an in-flight OAuth flow was cancelled and cleaned up.
     */
    fun onActivityResumed(nowMs: Long = clockMs()): Boolean {
        pruneExpiredDeferredRecordIfNeeded(nowMs)
        if (mobileOAuthInFlight && !mobileOAuthCallbackActive) {
            onMobileOAuthCancelled()
            return true
        }
        return false
    }

    /**
     * Strictly correlates an onPageFinished(view, url) callback with live WebView URL and the
     * active main-frame load before minting a fresh per-document `committedDocToken` and (only
     * on expected post-auth Hub destinations) releasing the OAuth latch.
     *
     * Returns true ONLY when the callback belongs to the committed live document on the trusted
     * Hub origin; returns false for null, off-origin, or stale finish callbacks from superseded loads.
     */
    fun onPageFinishedObserved(
        liveWebViewUrl: String?,
        pageFinishedUrl: String?,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
    ): Boolean {
        if (liveWebViewUrl.isNullOrBlank() || pageFinishedUrl.isNullOrBlank()) return false
        if (!isSameOrigin(liveWebViewUrl, baseOrigin)) return false
        if (!isSameDocument(pageFinishedUrl, liveWebViewUrl)) return false

        val prevActive = activeLoadUrl
        if (prevActive != null &&
            !isSameDocument(pageFinishedUrl, prevActive) &&
            !isAllowedRedirectTransition(prevActive, pageFinishedUrl, baseOrigin, isTrustedUiUrl)
        ) {
            return false
        }

        committedDocumentUrl = liveWebViewUrl
        activeLoadUrl = liveWebViewUrl

        if (isCurrentNavigationFailed()) {
            prevActiveUrlBeforePreCommitFinish = prevActive
            committedDocToken = null
            activeLoadCommitted = false
            return true
        }

        val landedOnExpectedHubUi = isExpectedPostAuthDestination(liveWebViewUrl, baseOrigin, isTrustedUiUrl)
        if (!landedOnExpectedHubUi) {
            committedDocToken = null
            activeLoadCommitted = false
            return true
        }

        activeLoadCommitted = true
        ambiguousPreCommitErrorOnActiveGen = false
        oauthCallbackInterruptedByPreCommitError = false
        prevActiveUrlBeforePreCommitFinish = null
        previousCommittedDocToken = null
        committedDocToken = newDocToken()

        val cameFromAuthRedirect = lastAuthNavigationObserved || isAuthOrOAuthUrl(prevActive)
        if (mobileOAuthCallbackActive) {
            mobileOAuthInFlight = false
            mobileOAuthCallbackActive = false
            pendingAwaitingAuth = false
            lastAuthNavigationObserved = false
        } else if (cameFromAuthRedirect && !mobileOAuthInFlight) {
            pendingAwaitingAuth = false
            lastAuthNavigationObserved = false
        } else if (!mobileOAuthInFlight && pendingAwaitingAuth && deferredRecord != null) {
            val def = deferredRecord!!
            val atRoot = isSameDocument(liveWebViewUrl, "$baseOrigin/")
            val atTarget = isSameDocument(liveWebViewUrl, "$baseOrigin${def.canonicalTarget}")
            if (!atRoot && !atTarget) {
                clearPendingAndDeferred()
            }
        }
        return true
    }

    /**
     * Returns true when `onPageFinished` landed on an expected trusted Hub UI URL after an
     * ambiguous pre-commit main-frame error, indicating MainActivity should run the read-only
     * live-document health probe bound to `(navigationGeneration, activeMainFrameLoadId)`.
     */
    fun shouldProbeHealthyCommitAfterPreCommitError(
        liveWebViewUrl: String?,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
    ): Boolean {
        return isCurrentNavigationFailed() &&
            ambiguousPreCommitErrorOnActiveGen &&
            isExpectedPostAuthDestination(liveWebViewUrl, baseOrigin, isTrustedUiUrl)
    }

    /**
     * Reconciles the live-document health probe result for an ambiguous pre-commit error
     * (e.g. a late same-URL error from load #1 arriving between load #2's `onPageStarted` and
     * `onPageFinished`).
     *
     * - Stale probes (`expectedGeneration != navigationGeneration` or
     *   `expectedMainFrameLoadId != activeMainFrameLoadId`) are discarded cleanly.
     * - `PREVIOUS_DOCUMENT`: the JS probe observed the previous document's nonce token instead of
     *   a replacement commit — reject WITHOUT disabling `ambiguousPreCommitErrorOnActiveGen`, so a
     *   subsequent healthy finish of the real replacement document can still recover!
     * - `UNHEALTHY`: confirmed HTTP 4xx/5xx or transport error document — keep generation failed,
     *   disable recovery for this generation, and preserve `pendingTarget`.
     * - `HEALTHY_NEW_DOCUMENT` on a trusted Hub UI URL: recover the generation, mint & return a
     *   fresh `committedDocToken`, clear `previousCommittedDocToken`, and release OAuth latch.
     */
    fun onVerifiedHealthyCommitAfterPreCommitError(
        expectedGeneration: Long,
        expectedMainFrameLoadId: Long,
        liveWebViewUrl: String?,
        probeStatus: HealthyHubDocumentProbeStatus,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
    ): String? {
        if (expectedGeneration != navigationGeneration || expectedMainFrameLoadId != activeMainFrameLoadId) {
            return null
        }
        if (!isCurrentNavigationFailed() || !ambiguousPreCommitErrorOnActiveGen) {
            return null
        }
        if (probeStatus == HealthyHubDocumentProbeStatus.PREVIOUS_DOCUMENT) {
            // Keep ambiguousPreCommitErrorOnActiveGen intact so the real replacement commit can recover!
            return null
        }
        if (probeStatus != HealthyHubDocumentProbeStatus.HEALTHY_NEW_DOCUMENT ||
            !isExpectedPostAuthDestination(liveWebViewUrl, baseOrigin, isTrustedUiUrl)
        ) {
            ambiguousPreCommitErrorOnActiveGen = false
            oauthCallbackInterruptedByPreCommitError = false
            prevActiveUrlBeforePreCommitFinish = null
            return null
        }

        failedNavigationGeneration = -1L
        ambiguousPreCommitErrorOnActiveGen = false
        committedDocumentUrl = liveWebViewUrl
        activeLoadUrl = liveWebViewUrl
        activeLoadCommitted = true
        previousCommittedDocToken = null
        val freshToken = newDocToken()
        committedDocToken = freshToken

        val prevActive = prevActiveUrlBeforePreCommitFinish
        prevActiveUrlBeforePreCommitFinish = null
        val wasOAuthCallback = oauthCallbackInterruptedByPreCommitError
        oauthCallbackInterruptedByPreCommitError = false
        val cameFromAuthRedirect = wasOAuthCallback || lastAuthNavigationObserved || isAuthOrOAuthUrl(prevActive)
        if (wasOAuthCallback || mobileOAuthCallbackActive) {
            mobileOAuthInFlight = false
            mobileOAuthCallbackActive = false
            pendingAwaitingAuth = false
            lastAuthNavigationObserved = false
        } else if (cameFromAuthRedirect && !mobileOAuthInFlight) {
            pendingAwaitingAuth = false
            lastAuthNavigationObserved = false
        } else if (!mobileOAuthInFlight && pendingAwaitingAuth && deferredRecord != null) {
            val def = deferredRecord!!
            val atRoot = isSameDocument(liveWebViewUrl, "$baseOrigin/")
            val atTarget = isSameDocument(liveWebViewUrl, "$baseOrigin${def.canonicalTarget}")
            if (!atRoot && !atTarget) {
                clearPendingAndDeferred()
            }
        }
        return freshToken
    }

    fun onVerifiedHealthyCommitAfterPreCommitError(
        expectedGeneration: Long,
        expectedMainFrameLoadId: Long,
        liveWebViewUrl: String?,
        healthy: Boolean,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
    ): String? {
        return onVerifiedHealthyCommitAfterPreCommitError(
            expectedGeneration = expectedGeneration,
            expectedMainFrameLoadId = expectedMainFrameLoadId,
            liveWebViewUrl = liveWebViewUrl,
            probeStatus = if (healthy) {
                HealthyHubDocumentProbeStatus.HEALTHY_NEW_DOCUMENT
            } else {
                HealthyHubDocumentProbeStatus.UNHEALTHY
            },
            isTrustedUiUrl = isTrustedUiUrl
        )
    }

    private enum class DeferredStoreReconcileStatus {
        NONE,
        VALID_RESTORED,
        EXPIRED_OR_INVALID_CLEARED
    }

    private fun hydrateDeferredRecordFromStore(
        unlockForAuthCallback: Boolean,
        nowMs: Long = clockMs()
    ): DeferredStoreReconcileStatus {
        val loaded = deferredStore?.load() ?: return DeferredStoreReconcileStatus.NONE
        if (!isValidDeferredRecord(loaded, nowMs, baseOrigin, deferredTtlMs)) {
            deferredStore.clear()
            return DeferredStoreReconcileStatus.EXPIRED_OR_INVALID_CLEARED
        }
        val validated = NotificationDeepLinkValidator.validate(loaded.canonicalTarget, baseOrigin)
        if (!validated.valid || validated.kind == NotificationTargetKind.ARTIFACT || validated.canonicalPath == "/") {
            deferredStore.clear()
            return DeferredStoreReconcileStatus.EXPIRED_OR_INVALID_CLEARED
        }
        recordConsumedToken(loaded.replayToken)
        deferredRecord = loaded
        pendingTarget = validated
        pendingReplayToken = loaded.replayToken
        pendingSavedAtMs = loaded.savedAtMs
        pendingDeferredSavedAtMs = loaded.savedAtMs
        pendingLoadedViaInitialUrl = false
        fallbackAttemptsForPending = 0
        activeLoginAttemptId = loaded.loginAttemptId
        // ALWAYS preserve pendingAwaitingAuth = true on restore unless explicitly unlocked by
        // an active familyhub://auth-callback delivery!
        pendingAwaitingAuth = !unlockForAuthCallback
        return DeferredStoreReconcileStatus.VALID_RESTORED
    }

    fun restoreSavedState(savedState: NotificationDeepLinkSavedState?) {
        consumedTokens.clear()
        consumedTokensUtf8Bytes = 0
        pendingTarget = null
        pendingReplayToken = null
        pendingSavedAtMs = 0L
        pendingDeferredSavedAtMs = 0L
        pendingLoadedViaInitialUrl = false
        pendingAwaitingAuth = false
        fallbackAttemptsForPending = 0
        deferredRecord = null
        inFlightDispatch = null
        inFlightPollBudget = null
        mobileOAuthInFlight = false
        mobileOAuthCallbackActive = false
        oauthCallbackInterruptedByPreCommitError = false
        ambiguousPreCommitErrorOnActiveGen = false
        prevActiveUrlBeforePreCommitFinish = null
        lastAuthNavigationObserved = false
        activeLoginAttemptId = null
        activeLoadUrl = null
        committedDocumentUrl = null
        committedDocToken = null
        previousCommittedDocToken = null
        activeLoadCommitted = false

        if (savedState != null) {
            for (tok in savedState.consumedTokens) {
                val clean = tok.trim()
                if (NotificationIntentSigner.isValidReplayToken(clean)) {
                    recordConsumedToken(clean)
                }
            }
            mobileOAuthInFlight = savedState.mobileOAuthInFlight
            if (isValidLoginAttemptId(savedState.loginAttemptId)) {
                activeLoginAttemptId = savedState.loginAttemptId
            }
        }

        // ALWAYS reconcile against NotificationPrefs FIRST as the single authoritative source
        // for deferred OAuth targets:
        //  - Expired/corrupt prefs record -> cleared immediately AND any bare bundle target discarded
        //  - Valid prefs record -> restored with original savedAtMs & pendingAwaitingAuth = true
        //  - No prefs record -> only a genuinely non-auth transient bundle target with a valid
        //    non-expired timestamp may restore (never resurrecting cancelled/cleared OAuth targets!)
        val storeStatus = hydrateDeferredRecordFromStore(unlockForAuthCallback = false)
        when (storeStatus) {
            DeferredStoreReconcileStatus.VALID_RESTORED -> {
                // Authoritative deferred record restored with pendingAwaitingAuth = true & original savedAtMs
            }
            DeferredStoreReconcileStatus.EXPIRED_OR_INVALID_CLEARED -> {
                // Expired/corrupt deferred record cleared: discard any bare bundle target too!
                mobileOAuthInFlight = false
                activeLoginAttemptId = null
            }
            DeferredStoreReconcileStatus.NONE -> {
                if (savedState != null &&
                    !savedState.pendingIsAuthDeferred &&
                    !savedState.mobileOAuthInFlight &&
                    savedState.loginAttemptId.isNullOrBlank()
                ) {
                    val nowMs = clockMs()
                    val savedAt = savedState.pendingSavedAtMs
                    val validTransientTimestamp = savedAt > 0L &&
                        nowMs - savedAt <= deferredTtlMs &&
                        savedAt <= nowMs + MAX_DEFERRED_FUTURE_SKEW_MS
                    val savedPath = savedState.pendingTargetPath?.trim()
                    if (validTransientTimestamp && !savedPath.isNullOrEmpty()) {
                        val validated = NotificationDeepLinkValidator.validate(savedPath, baseOrigin)
                        if (validated.valid && validated.kind != NotificationTargetKind.ARTIFACT && validated.canonicalPath != "/") {
                            pendingTarget = validated
                            pendingSavedAtMs = savedAt
                        }
                    }
                }
            }
        }
    }

    fun exportSavedState(): NotificationDeepLinkSavedState {
        // NEVER save an OAuth-deferred target as a bare pendingTarget in savedInstanceState!
        // Only NotificationPrefs holds deferred OAuth targets (with original savedAtMs TTL & loginAttemptId).
        val isAuthDeferred = pendingAwaitingAuth ||
            mobileOAuthInFlight ||
            mobileOAuthCallbackActive ||
            deferredRecord != null
        val transientPendingPath = if (!isAuthDeferred) pendingTarget?.canonicalPath else null
        val transientSavedAt = if (transientPendingPath != null) pendingSavedAtMs else 0L
        return NotificationDeepLinkSavedState(
            pendingTargetPath = transientPendingPath,
            consumedTokens = consumedTokens.toList(),
            mobileOAuthInFlight = mobileOAuthInFlight,
            loginAttemptId = activeLoginAttemptId,
            pendingIsAuthDeferred = isAuthDeferred,
            pendingSavedAtMs = transientSavedAt
        )
    }

    /**
     * Verifies HMAC-SHA256 provenance of an incoming notification Intent.
     * Strictly rejects unsigned, forged, wrong-action, wrong-target, or oversized-token Intents
     * without mutating the replay cache or any pending target.
     */
    fun verifySignedIntent(
        hmacKey: ByteArray,
        action: String?,
        rawTarget: String?,
        explicitToken: String?,
        eventId: Long,
        providedMacHex: String?
    ): ValidatedNotificationTarget? {
        if (action != NotificationDeepLinkIds.ACTION_OPEN_NOTIFICATION_DEEPLINK) return null
        if (!NotificationIntentSigner.isValidReplayToken(explicitToken)) return null
        val validated = NotificationDeepLinkValidator.validate(rawTarget, baseOrigin)
        if (!validated.valid) return null
        val ok = NotificationIntentSigner.verify(
            keyBytes = hmacKey,
            action = action,
            eventId = eventId,
            replayToken = explicitToken,
            rawTarget = rawTarget,
            canonicalTarget = validated.canonicalPath,
            providedMacHex = providedMacHex
        )
        return if (ok) validated else null
    }

    fun onColdStartSignedNotificationIntent(
        hmacKey: ByteArray,
        action: String?,
        rawTarget: String?,
        explicitToken: String?,
        eventId: Long,
        providedMacHex: String?,
        restoredFromSavedState: Boolean
    ): NotificationDispatchDecision {
        val validated = verifySignedIntent(
            hmacKey = hmacKey,
            action = action,
            rawTarget = rawTarget,
            explicitToken = explicitToken,
            eventId = eventId,
            providedMacHex = providedMacHex
        ) ?: return NotificationDispatchDecision(NotificationDispatchActionType.NONE)

        val token = explicitToken!!
        if (restoredFromSavedState || consumedTokens.contains(token)) {
            return NotificationDispatchDecision(NotificationDispatchActionType.NONE)
        }
        recordConsumedToken(token)
        if (validated.kind == NotificationTargetKind.ARTIFACT) {
            clearPendingAndDeferred()
            return NotificationDispatchDecision(NotificationDispatchActionType.OPEN_CUSTOM_TAB, validated)
        }
        if (validated.canonicalPath == "/") {
            clearPendingAndDeferred()
            return NotificationDispatchDecision(NotificationDispatchActionType.NONE, validated)
        }
        pendingTarget = validated
        pendingReplayToken = token
        pendingSavedAtMs = clockMs()
        pendingDeferredSavedAtMs = 0L
        pendingAwaitingAuth = false
        fallbackAttemptsForPending = 0
        inFlightDispatch = null
        inFlightPollBudget = null
        if (mobileOAuthInFlight) {
            pendingLoadedViaInitialUrl = false
            pendingAwaitingAuth = true
            persistDeferredOAuthRecord(validated, token, preserveAttempts = false)
            return NotificationDispatchDecision(NotificationDispatchActionType.QUEUE_PENDING_WAIT_FOR_PAGE, validated)
        }
        clearDeferredRecordOnly()
        pendingLoadedViaInitialUrl = true
        return NotificationDispatchDecision(
            action = NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_TARGET,
            target = validated,
            loadUrl = validated.canonicalUrl
        )
    }

    fun onWarmStartSignedNotificationIntent(
        hmacKey: ByteArray,
        action: String?,
        rawTarget: String?,
        explicitToken: String?,
        eventId: Long,
        providedMacHex: String?,
        liveWebViewUrl: String?,
        webViewLoading: Boolean,
        loadingUrl: String? = null,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) },
        isAllowedNavUrl: (String?) -> Boolean = { OriginGuard.isAllowedWebViewNavigationUrl(it) }
    ): NotificationDispatchDecision {
        val validated = verifySignedIntent(
            hmacKey = hmacKey,
            action = action,
            rawTarget = rawTarget,
            explicitToken = explicitToken,
            eventId = eventId,
            providedMacHex = providedMacHex
        ) ?: return NotificationDispatchDecision(NotificationDispatchActionType.NONE)

        val token = explicitToken!!
        if (consumedTokens.contains(token)) {
            return NotificationDispatchDecision(NotificationDispatchActionType.NONE)
        }
        recordConsumedToken(token)
        if (validated.kind == NotificationTargetKind.ARTIFACT) {
            clearPendingAndDeferred()
            return NotificationDispatchDecision(NotificationDispatchActionType.OPEN_CUSTOM_TAB, validated)
        }

        // Keep pendingTarget queued until live JS dispatch explicitly confirms "accepted".
        pendingTarget = validated
        pendingReplayToken = token
        pendingSavedAtMs = clockMs()
        pendingDeferredSavedAtMs = 0L
        pendingLoadedViaInitialUrl = false
        pendingAwaitingAuth = false
        fallbackAttemptsForPending = 0
        inFlightDispatch = null
        inFlightPollBudget = null

        val onAuthUrl = isAuthOrOAuthUrl(liveWebViewUrl) || isAuthOrOAuthUrl(loadingUrl)
        if (mobileOAuthInFlight || onAuthUrl) {
            pendingAwaitingAuth = true
            persistDeferredOAuthRecord(validated, token, preserveAttempts = false)
            return NotificationDispatchDecision(NotificationDispatchActionType.QUEUE_PENDING_WAIT_FOR_PAGE, validated)
        }
        clearDeferredRecordOnly()

        val liveReadyOnTrustedUi = !webViewLoading &&
            !isCurrentNavigationFailed() &&
            committedDocToken != null &&
            isExpectedPostAuthDestination(liveWebViewUrl, baseOrigin, isTrustedUiUrl)
        if (liveReadyOnTrustedUi) {
            return NotificationDispatchDecision(NotificationDispatchActionType.DISPATCH_TO_WEBVIEW, validated)
        }

        val loadingTrusted = webViewLoading &&
            !isCurrentNavigationFailed() &&
            isAllowedNavUrl(loadingUrl ?: liveWebViewUrl)
        if (loadingTrusted) {
            return NotificationDispatchDecision(NotificationDispatchActionType.QUEUE_PENDING_WAIT_FOR_PAGE, validated)
        }

        pendingLoadedViaInitialUrl = true
        return NotificationDispatchDecision(
            action = NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_TARGET,
            target = validated,
            loadUrl = validated.canonicalUrl
        )
    }

    /**
     * Issues a generation-, load-, and per-document-nonce-bound JS dispatch ticket if and only if:
     *  - No mobile OAuth flow is in flight and pending target is not parked awaiting auth
     *  - Any deferred OAuth record is non-expired and within bounded delivery attempts
     *  - Current navigation generation has NO correlated transport or HTTP error
     *  - A trusted non-auth Hub UI document has committed (`committedDocToken != null`)
     *  - Live WebView URL is strictly on the trusted Hub origin and non-auth UI route
     *    (compatible with same-document SPA `history.replaceState` query/hash rewrites!)
     *
     * Does NOT clear pendingTarget or deferredRecord until onJsDispatchResult confirms ACCEPTED.
     */
    fun prepareJsDispatch(
        liveWebViewUrl: String?,
        pageFinishedUrl: String? = null,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) }
    ): PendingJsDispatch? {
        pruneExpiredDeferredRecordIfNeeded()
        if (mobileOAuthInFlight || mobileOAuthCallbackActive || pendingAwaitingAuth) return null
        if (isCurrentNavigationFailed()) return null
        val pending = pendingTarget ?: return null
        if (pending.kind == NotificationTargetKind.ARTIFACT) return null
        val docToken = committedDocToken ?: return null
        if (!isExpectedPostAuthDestination(liveWebViewUrl, baseOrigin, isTrustedUiUrl)) return null
        if (pageFinishedUrl != null) {
            if (!isExpectedPostAuthDestination(pageFinishedUrl, baseOrigin, isTrustedUiUrl)) return null
            if (!isSameDocument(pageFinishedUrl, liveWebViewUrl)) return null
        }
        val committed = committedDocumentUrl
        if (committed != null && !isSameOrigin(liveWebViewUrl, committed)) {
            return null
        }
        val expectedDocKey = canonicalDocumentKey(liveWebViewUrl) ?: return null

        val def = deferredRecord
        if (def != null && def.canonicalTarget == pending.canonicalPath) {
            if (def.deliveryAttempts >= MAX_DEFERRED_DELIVERY_ATTEMPTS) {
                clearPendingAndDeferred()
                return null
            }
            val incremented = def.copy(deliveryAttempts = def.deliveryAttempts + 1)
            deferredRecord = incremented
            deferredStore?.save(incremented)
        }

        val confirmOnly = pendingLoadedViaInitialUrl &&
            (isSameDocument(liveWebViewUrl, pending.canonicalUrl) ||
                (committed != null && isSameDocument(committed, pending.canonicalUrl)))
        dispatchSeq += 1L
        val ticket = PendingJsDispatch(
            generation = navigationGeneration,
            mainFrameLoadId = activeMainFrameLoadId,
            dispatchSeq = dispatchSeq,
            dispatchId = "d_${navigationGeneration}_${activeMainFrameLoadId}_$dispatchSeq",
            expectedDocToken = docToken,
            target = pending,
            confirmRouterOnly = confirmOnly,
            expectedDocumentKey = expectedDocKey
        )
        inFlightDispatch = ticket
        inFlightPollBudget = NotificationDeepLinkPollBudget(bootStartedAtMs = monotonicClockMs())
        return ticket
    }

    /**
     * Checks whether the active dispatch ticket has exceeded its current phase deadline
     * (`BOOT_READINESS_TIMEOUT_MS = 18s` or `ROUTER_ACK_TIMEOUT_MS = 5s`) independently of JS
     * callbacks. If expired, retires the ticket cleanly and returns `KEEP_PENDING_ON_ERROR`.
     */
    fun checkActiveTicketDeadline(
        ticket: PendingJsDispatch,
        nowMs: Long = monotonicClockMs()
    ): NotificationJsCallbackOutcome? {
        if (!isTicketStillActive(ticket)) {
            return NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
        }
        val budget = inFlightPollBudget ?: return null
        if (!budget.isExpired(nowMs)) return null
        inFlightDispatch = null
        inFlightPollBudget = null
        pendingLoadedViaInitialUrl = false
        return NotificationJsCallbackOutcome(
            action = NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR,
            target = ticket.target,
            pollDelayMs = 0L,
            pollPhase = budget.currentPhase()
        )
    }

    fun currentTicketRemainingDeadlineMs(
        ticket: PendingJsDispatch,
        nowMs: Long = monotonicClockMs()
    ): Long {
        if (!isTicketStillActive(ticket)) return 0L
        return inFlightPollBudget?.remainingMs(nowMs) ?: 0L
    }

    /**
     * Independent watchdog expiration callback for `MainActivity`'s Handler timer — retires an
     * active ticket even if `WebView.evaluateJavascript` never invokes its callback.
     */
    fun onTicketWatchdogTimeout(
        ticket: PendingJsDispatch,
        nowMs: Long = monotonicClockMs()
    ): NotificationJsCallbackOutcome {
        if (!isTicketStillActive(ticket)) {
            return NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
        }
        val budget = inFlightPollBudget
        val phase = budget?.currentPhase() ?: NotificationPollPhase.BOOT_READINESS
        if (budget != null && !budget.isExpired(nowMs)) {
            return NotificationJsCallbackOutcome(
                action = NotificationJsCallbackAction.CONTINUE_POLLING,
                target = ticket.target,
                pollDelayMs = budget.remainingMs(nowMs),
                pollPhase = phase
            )
        }
        inFlightDispatch = null
        inFlightPollBudget = null
        pendingLoadedViaInitialUrl = false
        return NotificationJsCallbackOutcome(
            action = NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR,
            target = ticket.target,
            pollDelayMs = 0L,
            pollPhase = phase
        )
    }

    /**
     * Reconciles a sync or async JS acknowledgement against (generation, mainFrameLoadId,
     * dispatchSeq, expectedDocToken, liveWebViewUrl) and enforces ticket-scoped phase deadlines
     * BEFORE any phase transition (`AWAITING_BOOT` -> `PENDING`) or terminal acceptance.
     */
    fun onJsDispatchResult(
        ticket: PendingJsDispatch,
        status: NotificationJsDispatchStatus,
        liveWebViewUrl: String?,
        isTrustedUiUrl: (String?) -> Boolean = { OriginGuard.isTrustedFamilyHubUiUrl(it) },
        pollNowMs: Long = monotonicClockMs()
    ): NotificationJsCallbackOutcome {
        if (mobileOAuthInFlight || mobileOAuthCallbackActive) {
            return NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
        }
        val active = inFlightDispatch
        val currentToken = committedDocToken
        if (active == null ||
            currentToken == null ||
            active.generation != ticket.generation ||
            active.mainFrameLoadId != ticket.mainFrameLoadId ||
            active.dispatchSeq != ticket.dispatchSeq ||
            active.expectedDocToken != ticket.expectedDocToken ||
            ticket.generation != navigationGeneration ||
            ticket.mainFrameLoadId != activeMainFrameLoadId ||
            ticket.dispatchSeq != dispatchSeq ||
            ticket.expectedDocToken != currentToken ||
            isCurrentNavigationFailed()
        ) {
            return NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
        }
        if (liveWebViewUrl.isNullOrBlank() ||
            !isExpectedPostAuthDestination(liveWebViewUrl, baseOrigin, isTrustedUiUrl)
        ) {
            inFlightDispatch = null
            inFlightPollBudget = null
            return NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
        }

        val budget = inFlightPollBudget ?: NotificationDeepLinkPollBudget(bootStartedAtMs = pollNowMs).also {
            inFlightPollBudget = it
        }
        // Always enforce the current phase deadline BEFORE allowing a late phase transition
        // (e.g. AWAITING_BOOT -> PENDING after 18s) or accepting a late terminal result!
        if (budget.isExpired(pollNowMs)) {
            inFlightDispatch = null
            inFlightPollBudget = null
            pendingLoadedViaInitialUrl = false
            return NotificationJsCallbackOutcome(
                action = NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR,
                target = ticket.target,
                pollDelayMs = 0L,
                pollPhase = budget.currentPhase()
            )
        }

        if (status == NotificationJsDispatchStatus.AWAITING_BOOT ||
            status == NotificationJsDispatchStatus.PENDING
        ) {
            val decision = budget.evaluate(status, pollNowMs)
            if (decision.shouldContinue) {
                return NotificationJsCallbackOutcome(
                    action = NotificationJsCallbackAction.CONTINUE_POLLING,
                    target = ticket.target,
                    pollDelayMs = decision.delayMs,
                    pollPhase = decision.phase
                )
            }
            inFlightDispatch = null
            inFlightPollBudget = null
            pendingLoadedViaInitialUrl = false
            return NotificationJsCallbackOutcome(
                action = NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR,
                target = ticket.target,
                pollDelayMs = 0L,
                pollPhase = decision.phase
            )
        }

        inFlightDispatch = null
        inFlightPollBudget = null
        return when (status) {
            NotificationJsDispatchStatus.ACCEPTED -> {
                clearPendingAndDeferred()
                NotificationJsCallbackOutcome(NotificationJsCallbackAction.COMPLETED, ticket.target)
            }
            NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED -> {
                // Keep pendingTarget and persist natively across Activity recreation for post-OAuth delivery.
                pendingLoadedViaInitialUrl = false
                if (persistDeferredOAuthRecord(ticket.target, pendingReplayToken, preserveAttempts = true)) {
                    pendingAwaitingAuth = true
                    NotificationJsCallbackOutcome(NotificationJsCallbackAction.DEFER_UNAUTHENTICATED, ticket.target)
                } else {
                    NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
                }
            }
            NotificationJsDispatchStatus.NO_ROUTER -> {
                // Keep pendingTarget pending until fallback destination commits and confirms delivery!
                if (fallbackAttemptsForPending < MAX_NO_ROUTER_FALLBACK_ATTEMPTS) {
                    fallbackAttemptsForPending += 1
                    pendingLoadedViaInitialUrl = true
                    NotificationJsCallbackOutcome(NotificationJsCallbackAction.FALLBACK_LOAD_URL, ticket.target)
                } else {
                    pendingLoadedViaInitialUrl = false
                    NotificationJsCallbackOutcome(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, ticket.target)
                }
            }
            NotificationJsDispatchStatus.REJECTED -> {
                pendingLoadedViaInitialUrl = false
                NotificationJsCallbackOutcome(NotificationJsCallbackAction.KEEP_PENDING_ON_REJECTED, ticket.target)
            }
            NotificationJsDispatchStatus.STALE -> {
                NotificationJsCallbackOutcome(NotificationJsCallbackAction.DISCARD_STALE)
            }
            NotificationJsDispatchStatus.ERROR -> {
                pendingLoadedViaInitialUrl = false
                NotificationJsCallbackOutcome(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, ticket.target)
            }
            NotificationJsDispatchStatus.AWAITING_BOOT,
            NotificationJsDispatchStatus.PENDING -> {
                NotificationJsCallbackOutcome(NotificationJsCallbackAction.CONTINUE_POLLING, ticket.target)
            }
        }
    }

    fun clearPending() {
        clearPendingAndDeferred()
    }
}
