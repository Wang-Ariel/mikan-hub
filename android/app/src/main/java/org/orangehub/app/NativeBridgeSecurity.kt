package org.orangehub.app

import android.content.SharedPreferences
import org.json.JSONArray
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID

object OriginGuard {
    const val BASE_HOST = BuildConfig.HUB_BASE_HOST
    const val BASE_URL = BuildConfig.HUB_BASE_URL
    const val CHANNEL_NAME = "FamilyHubNativeChannel"
    private val TRUSTED_SHARE_UI_PATH_RE = Regex("^/(?:s|share)/[A-Za-z0-9_-]{1,64}$")
    private val ARTIFACT_PATH_RE = Regex("^/+a(?:/|$)|^/+api/+artifact-host(?:/|$)", RegexOption.IGNORE_CASE)

    private fun hasUnsafeChars(raw: String): Boolean {
        for (ch in raw) {
            if (ch.code <= 0x20 || ch.code == 0x7F || ch == '\\') return true
        }
        return false
    }

    private fun isArtifactPath(path: String?): Boolean {
        if (path.isNullOrEmpty()) return false
        return ARTIFACT_PATH_RE.containsMatchIn(path)
    }

    private fun isTrustedUiPathExact(path: String): Boolean {
        if (path.isEmpty() || path == "/") return true
        if (path == "/family" || path.startsWith("/family/")) return true
        if (path == "/store" || path.startsWith("/store/")) return true
        if (TRUSTED_SHARE_UI_PATH_RE.matches(path)) return true
        return false
    }

    private fun decodeAndCheckSafePath(rawUrl: String?): Pair<String, String>? {
        if (!isTrustedBaseOrigin(rawUrl)) return null
        val trimmed = rawUrl!!.trim()
        val rawPath = try {
            URL(trimmed).path ?: ""
        } catch (_: Exception) {
            return null
        }
        if (rawPath.contains("..") || rawPath.contains("//") || rawPath.contains("\\") || hasUnsafeChars(rawPath)) {
            return null
        }
        val decodedPath = try {
            URLDecoder.decode(rawPath, "UTF-8")
        } catch (_: Exception) {
            return null
        }
        if (decodedPath.contains("..") || decodedPath.contains("//") || decodedPath.contains("\\") || hasUnsafeChars(decodedPath)) {
            return null
        }
        return rawPath to decodedPath
    }

    fun isTrustedHttpsOrigin(rawUrl: String?, expectedHost: String): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        val trimmed = rawUrl.trim()
        if (hasUnsafeChars(trimmed)) return false
        return try {
            val parsed = URL(trimmed)
            val scheme = parsed.protocol?.lowercase(Locale.ROOT) ?: ""
            val host = parsed.host?.lowercase(Locale.ROOT) ?: ""
            val port = parsed.port
            scheme == "https" &&
                host.equals(expectedHost, ignoreCase = true) &&
                (port == -1 || port == 443) &&
                parsed.userInfo.isNullOrEmpty()
        } catch (_: Exception) {
            false
        }
    }

    fun isTrustedBaseOrigin(rawUrl: String?): Boolean = isTrustedHttpsOrigin(rawUrl, BASE_HOST)

    /**
     * Returns true ONLY for trusted Family Hub UI document routes on BASE_HOST.
     * Explicitly rejects hosted artifacts (/a/..., /api/artifact-host/...), Pingvin edit routes,
     * arbitrary API paths, and path-traversal or double-slash bypass attempts.
     */
    fun isTrustedFamilyHubUiUrl(rawUrl: String?): Boolean {
        val (rawPath, decodedPath) = decodeAndCheckSafePath(rawUrl) ?: return false
        if (isArtifactPath(rawPath) || isArtifactPath(decodedPath)) return false
        return isTrustedUiPathExact(rawPath) && isTrustedUiPathExact(decodedPath)
    }

    /**
     * Returns true ONLY for URLs permitted to load inside the privileged WebView:
     * trusted Family Hub UI routes plus the one-time mobile OAuth handoff endpoint.
     * Hosted artifacts (/a/...) and all other routes MUST open outside the privileged WebView.
     */
    fun isAllowedWebViewNavigationUrl(rawUrl: String?): Boolean {
        if (isTrustedFamilyHubUiUrl(rawUrl)) return true
        val (rawPath, decodedPath) = decodeAndCheckSafePath(rawUrl) ?: return false
        return rawPath == "/api/family/mobile/exchange" && decodedPath == "/api/family/mobile/exchange"
    }

    fun isTrustedPhotosOrigin(rawUrl: String?): Boolean {
        if (!isTrustedHttpsOrigin(rawUrl, PhotoBackupPrefs.DEFAULT_PHOTOS_HOST)) return false
        val trimmed = rawUrl!!.trim()
        val pathOnly = try {
            URL(trimmed).path ?: ""
        } catch (_: Exception) {
            return false
        }
        if (pathOnly.contains("..") || pathOnly.contains("\\")) return false
        return true
    }

    /**
     * Authorizes an incoming WebViewCompat WebMessageListener call.
     * Requires the message to originate from the main frame of the exact trusted HTTPS origin,
     * AND requires the top-level WebView URL to be a trusted Family Hub UI route (never /a/... artifacts).
     */
    fun authorizeWebMessage(
        sourceOrigin: String?,
        isMainFrame: Boolean,
        topLevelUrl: String?
    ): Boolean {
        if (!isMainFrame) return false
        if (!isTrustedBaseOrigin(sourceOrigin)) return false
        if (!isTrustedFamilyHubUiUrl(topLevelUrl)) return false
        return true
    }
}

object ApkUpdateUrlValidator {
    private val CANONICAL_APK_FILE_PATH_RE =
        Regex("^/api/shares/[A-Za-z0-9_-]{1,64}/files/[A-Za-z0-9_-]{1,64}$")
    private val SAFE_QUERY_RE = Regex("^[A-Za-z0-9_=&.%-]{0,256}$")

    private fun hasUnsafeChars(raw: String): Boolean {
        for (ch in raw) {
            if (ch.code <= 0x20 || ch.code == 0x7F || ch == '\\') return true
        }
        return false
    }

    fun validateHopUrl(
        url: URL,
        expectedHost: String = OriginGuard.BASE_HOST,
        requireHttps: Boolean = true,
        allowedPort: Int? = null
    ): URL? {
        val raw = url.toString()
        if (raw.isBlank() || hasUnsafeChars(raw)) return null
        val scheme = url.protocol?.lowercase(Locale.ROOT) ?: ""
        if (requireHttps) {
            if (scheme != "https") return null
            val port = url.port
            if (port != -1 && port != 443) return null
        } else {
            if (scheme != "https" && scheme != "http") return null
            if (allowedPort != null && url.port != allowedPort) return null
        }
        val host = url.host?.lowercase(Locale.ROOT) ?: ""
        if (!host.equals(expectedHost, ignoreCase = true)) return null
        if (!url.userInfo.isNullOrEmpty()) return null
        if (!url.ref.isNullOrEmpty()) return null

        val rawPath = url.path ?: ""
        if (!CANONICAL_APK_FILE_PATH_RE.matches(rawPath)) return null
        val decodedPath = try {
            URLDecoder.decode(rawPath, "UTF-8")
        } catch (_: Exception) {
            return null
        }
        if (!CANONICAL_APK_FILE_PATH_RE.matches(decodedPath)) return null

        val query = url.query
        if (!query.isNullOrEmpty() && !SAFE_QUERY_RE.matches(query)) return null

        return url
    }

    fun validateInitialRelativePath(
        rawPath: String?,
        baseOrigin: String = OriginGuard.BASE_URL,
        expectedHost: String = OriginGuard.BASE_HOST,
        requireHttps: Boolean = true,
        allowedPort: Int? = null
    ): URL? {
        if (rawPath.isNullOrBlank()) return null
        val trimmed = rawPath.trim()
        if (!trimmed.startsWith("/api/shares/")) return null
        if (trimmed.startsWith("//") || trimmed.contains("://") || hasUnsafeChars(trimmed)) return null
        return try {
            val base = URL(baseOrigin)
            val resolved = URL(base, trimmed)
            validateHopUrl(resolved, expectedHost, requireHttps, allowedPort)
        } catch (_: Exception) {
            null
        }
    }

    fun resolveAndValidateRedirect(
        currentUrl: URL,
        locationHeader: String?,
        expectedHost: String = OriginGuard.BASE_HOST,
        requireHttps: Boolean = true,
        allowedPort: Int? = null
    ): URL? {
        if (locationHeader.isNullOrBlank()) return null
        val trimmed = locationHeader.trim()
        if (hasUnsafeChars(trimmed)) return null
        return try {
            val resolved = URL(currentUrl, trimmed)
            validateHopUrl(resolved, expectedHost, requireHttps, allowedPort)
        } catch (_: Exception) {
            null
        }
    }
}

object ApkDownloadClient {
    const val MAX_UPDATE_REDIRECTS = 3

    fun downloadWithStrictHopValidation(
        initialUrl: URL,
        outFile: File,
        cookie: String?,
        userAgent: String,
        expectedHost: String = OriginGuard.BASE_HOST,
        requireHttps: Boolean = true,
        allowedPort: Int? = null,
        onProgress: ((Int, String) -> Unit)? = null
    ): String {
        var currentUrl: URL = ApkUpdateUrlValidator.validateHopUrl(
            initialUrl,
            expectedHost = expectedHost,
            requireHttps = requireHttps,
            allowedPort = allowedPort
        ) ?: throw SecurityException("拒绝从非法的更新路径下载安装包")

        var redirects = 0
        while (true) {
            // Re-verify the exact URL instance before opening connection or attaching Cookie
            val verifiedUrl = ApkUpdateUrlValidator.validateHopUrl(
                currentUrl,
                expectedHost = expectedHost,
                requireHttps = requireHttps,
                allowedPort = allowedPort
            ) ?: throw SecurityException("拒绝从非信任域名或非白名单路径下载安装包")

            val conn = (verifiedUrl.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = 20000
                readTimeout = 120000
                if (!cookie.isNullOrEmpty()) setRequestProperty("Cookie", cookie)
                setRequestProperty("User-Agent", userAgent)
            }
            try {
                val code = conn.responseCode
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    if (redirects >= MAX_UPDATE_REDIRECTS) {
                        throw SecurityException("重定向次数过多，已中止下载")
                    }
                    val loc = conn.getHeaderField("Location")
                        ?: throw SecurityException("重定向缺少目标地址")
                    val nextUrl = ApkUpdateUrlValidator.resolveAndValidateRedirect(
                        verifiedUrl,
                        loc,
                        expectedHost = expectedHost,
                        requireHttps = requireHttps,
                        allowedPort = allowedPort
                    ) ?: throw SecurityException("拒绝重定向至非白名单下载地址")
                    currentUrl = nextUrl
                    redirects++
                    continue
                }
                if (code !in 200..299) {
                    throw RuntimeException("下载失败 HTTP $code")
                }
                val totalBytes = conn.contentLengthLong
                var downloaded = 0L
                var lastPct = -1
                val buf = ByteArray(32768)
                val md = MessageDigest.getInstance("SHA-256")
                conn.inputStream.use { input ->
                    FileOutputStream(outFile).use { output ->
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            md.update(buf, 0, read)
                            output.write(buf, 0, read)
                            downloaded += read
                            if (totalBytes > 0 && onProgress != null) {
                                val pct = ((downloaded * 100) / totalBytes).toInt().coerceIn(0, 99)
                                if (pct != lastPct) {
                                    lastPct = pct
                                    onProgress(pct, "正在下载安装包… $pct%")
                                }
                            }
                        }
                    }
                }
                return md.digest().joinToString("") { "%02x".format(it) }
            } finally {
                conn.disconnect()
            }
        }
    }
}

data class ApkUpdateAttempt(
    val attemptId: String,
    val tempFile: File,
    val verifiedFile: File,
    val expectedSha256: String
)

data class VerifiedApkArtifact(
    val attemptId: String,
    val file: File,
    val expectedSha256: String,
    val fileSize: Long,
    val packageName: String = BuildConfig.APPLICATION_ID,
    val createdAtMs: Long = System.currentTimeMillis()
)

data class PendingInstallRecord(
    val attemptId: String,
    val filePath: String,
    val expectedSha256: String,
    val fileSize: Long,
    val packageName: String,
    val createdAtMs: Long
)

interface PendingInstallStore {
    fun save(record: PendingInstallRecord): Boolean
    fun load(): PendingInstallRecord?
    fun clear(): Boolean
    fun markConsumedAndClear(attemptId: String): Boolean
    fun isConsumed(attemptId: String): Boolean
}

class SharedPrefsPendingInstallStore(private val prefs: SharedPreferences) : PendingInstallStore {
    private fun readConsumedAttemptIds(): MutableList<String>? {
        val raw = prefs.getString(ApkUpdateCoordinator.STATE_KEY_CONSUMED_ATTEMPT_IDS, null)?.trim()
        if (raw.isNullOrBlank()) return mutableListOf()
        return try {
            val arr = JSONArray(raw)
            val list = mutableListOf<String>()
            for (i in 0 until arr.length()) {
                val id = arr.optString(i, "").trim()
                if (id.isNotBlank()) list.add(id)
            }
            list
        } catch (_: Exception) {
            null
        }
    }

    override fun save(record: PendingInstallRecord): Boolean {
        if (isConsumed(record.attemptId)) return false
        return prefs.edit()
            .putString(ApkUpdateCoordinator.STATE_KEY_ATTEMPT_ID, record.attemptId)
            .putString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH, record.filePath)
            .putString(ApkUpdateCoordinator.STATE_KEY_EXPECTED_SHA256, record.expectedSha256.lowercase(Locale.ROOT))
            .putLong(ApkUpdateCoordinator.STATE_KEY_FILE_SIZE, record.fileSize)
            .putString(ApkUpdateCoordinator.STATE_KEY_PACKAGE_NAME, record.packageName)
            .putLong(ApkUpdateCoordinator.STATE_KEY_CREATED_AT, record.createdAtMs)
            .commit()
    }

    override fun load(): PendingInstallRecord? {
        val attemptId = prefs.getString(ApkUpdateCoordinator.STATE_KEY_ATTEMPT_ID, null)?.trim() ?: return null
        val filePath = prefs.getString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH, null)?.trim() ?: return null
        val expectedSha256 = prefs.getString(ApkUpdateCoordinator.STATE_KEY_EXPECTED_SHA256, null)?.trim() ?: return null
        val fileSize = prefs.getLong(ApkUpdateCoordinator.STATE_KEY_FILE_SIZE, -1L)
        val packageName = prefs.getString(ApkUpdateCoordinator.STATE_KEY_PACKAGE_NAME, null)?.trim() ?: return null
        val createdAtMs = prefs.getLong(ApkUpdateCoordinator.STATE_KEY_CREATED_AT, -1L)
        if (attemptId.isBlank() || filePath.isBlank() || expectedSha256.isBlank() ||
            fileSize <= 0L || packageName.isBlank() || createdAtMs <= 0L
        ) {
            return null
        }
        if (isConsumed(attemptId)) {
            return null
        }
        return PendingInstallRecord(
            attemptId = attemptId,
            filePath = filePath,
            expectedSha256 = expectedSha256.lowercase(Locale.ROOT),
            fileSize = fileSize,
            packageName = packageName,
            createdAtMs = createdAtMs
        )
    }

    override fun clear(): Boolean {
        return prefs.edit()
            .remove(ApkUpdateCoordinator.STATE_KEY_ATTEMPT_ID)
            .remove(ApkUpdateCoordinator.STATE_KEY_FILE_PATH)
            .remove(ApkUpdateCoordinator.STATE_KEY_EXPECTED_SHA256)
            .remove(ApkUpdateCoordinator.STATE_KEY_FILE_SIZE)
            .remove(ApkUpdateCoordinator.STATE_KEY_PACKAGE_NAME)
            .remove(ApkUpdateCoordinator.STATE_KEY_CREATED_AT)
            .commit()
    }

    override fun markConsumedAndClear(attemptId: String): Boolean {
        val cleanId = attemptId.trim()
        if (cleanId.isBlank()) return false
        val existing = readConsumedAttemptIds() ?: return false
        if (!existing.contains(cleanId)) {
            existing.add(cleanId)
        }
        while (existing.size > ApkUpdateCoordinator.MAX_CONSUMED_ATTEMPT_IDS) {
            existing.removeAt(0)
        }
        val arr = JSONArray()
        existing.forEach { arr.put(it) }
        return prefs.edit()
            .remove(ApkUpdateCoordinator.STATE_KEY_ATTEMPT_ID)
            .remove(ApkUpdateCoordinator.STATE_KEY_FILE_PATH)
            .remove(ApkUpdateCoordinator.STATE_KEY_EXPECTED_SHA256)
            .remove(ApkUpdateCoordinator.STATE_KEY_FILE_SIZE)
            .remove(ApkUpdateCoordinator.STATE_KEY_PACKAGE_NAME)
            .remove(ApkUpdateCoordinator.STATE_KEY_CREATED_AT)
            .putString(ApkUpdateCoordinator.STATE_KEY_CONSUMED_ATTEMPT_IDS, arr.toString())
            .commit()
    }

    override fun isConsumed(attemptId: String): Boolean {
        val cleanId = attemptId.trim()
        if (cleanId.isBlank()) return true
        val existing = readConsumedAttemptIds() ?: return true
        return existing.contains(cleanId)
    }
}

/**
 * Coordinates in-app APK update downloads so every verified APK lives in a unique,
 * immutable per-attempt file retained across unknown-sources permission and installer handoff.
 * Later attempts can never overwrite or delete a previously verified artifact.
 * Persists a bounded pending-permission record so Activity recreation / process death while
 * system unknown-sources settings are open can safely restore and re-verify before installing.
 */
class ApkUpdateCoordinator(
    private val updateDir: File,
    private val expectedPackageName: String = BuildConfig.APPLICATION_ID,
    private val pendingStore: PendingInstallStore? = null,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val pendingTtlMs: Long = PENDING_INSTALL_TTL_MS
) {
    private var activeAttempt: ApkUpdateAttempt? = null
    private var pendingHandoffArtifact: VerifiedApkArtifact? = null
    private var pendingPermissionArtifact: VerifiedApkArtifact? = null
    private var pendingPermissionRestored: Boolean = false
    private val retainedVerifiedPaths = LinkedHashSet<String>()
    private val consumedAttemptIds = LinkedHashSet<String>()

    companion object {
        const val PENDING_INSTALL_TTL_MS = 10L * 60L * 1000L
        internal const val MAX_CONSUMED_ATTEMPT_IDS = 64
        private const val MAX_FUTURE_SKEW_MS = 60L * 1000L
        private val SHA256_HEX_RE = Regex("^[0-9a-fA-F]{64}$")

        const val STATE_KEY_ATTEMPT_ID = "fh_pending_install_attempt_id"
        const val STATE_KEY_FILE_PATH = "fh_pending_install_file_path"
        const val STATE_KEY_EXPECTED_SHA256 = "fh_pending_install_sha256"
        const val STATE_KEY_FILE_SIZE = "fh_pending_install_file_size"
        const val STATE_KEY_PACKAGE_NAME = "fh_pending_install_pkg"
        const val STATE_KEY_CREATED_AT = "fh_pending_install_created_at"
        const val STATE_KEY_CONSUMED_ATTEMPT_IDS = "fh_consumed_install_attempt_ids"

        fun sha256File(file: File): String {
            val md = MessageDigest.getInstance("SHA-256")
            val buf = ByteArray(32768)
            FileInputStream(file).use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    md.update(buf, 0, read)
                }
            }
            return md.digest().joinToString("") { "%02x".format(it) }
        }
    }

    private fun isWithinPrivateUpdateDir(candidate: File): Boolean {
        return try {
            val canonDir = updateDir.canonicalFile
            val canonCandidate = candidate.canonicalFile
            val parent = canonCandidate.parentFile ?: return false
            if (parent != canonDir) return false
            val name = canonCandidate.name
            name.startsWith("verified-") && name.lowercase(Locale.ROOT).endsWith(".apk")
        } catch (_: Exception) {
            false
        }
    }

    private fun isWithinTtl(createdAtMs: Long): Boolean {
        if (createdAtMs <= 0L) return false
        val now = clockMs()
        if (createdAtMs > now + MAX_FUTURE_SKEW_MS) return false
        val age = now - createdAtMs
        return age <= pendingTtlMs
    }

    private fun isArtifactFreshAndPresent(artifact: VerifiedApkArtifact): Boolean {
        return artifact.packageName == expectedPackageName &&
            isWithinTtl(artifact.createdAtMs) &&
            isWithinPrivateUpdateDir(artifact.file) &&
            artifact.file.isFile &&
            artifact.file.length() == artifact.fileSize
    }

    private fun pruneExpiredPendingLocked() {
        val perm = pendingPermissionArtifact
        if (perm != null && !isArtifactFreshAndPresent(perm)) {
            pendingPermissionArtifact = null
            pendingPermissionRestored = false
            pendingStore?.clear()
        }
        val handoff = pendingHandoffArtifact
        if (handoff != null && !isArtifactFreshAndPresent(handoff)) {
            pendingHandoffArtifact = null
        }
    }

    @Synchronized
    fun isDownloadingOrPending(): Boolean {
        pruneExpiredPendingLocked()
        return activeAttempt != null || pendingHandoffArtifact != null || pendingPermissionArtifact != null
    }

    @Synchronized
    fun getPendingPermissionArtifact(): VerifiedApkArtifact? {
        pruneExpiredPendingLocked()
        return pendingPermissionArtifact
    }

    @Synchronized
    fun isPendingPermissionRestored(): Boolean {
        pruneExpiredPendingLocked()
        return pendingPermissionArtifact != null && pendingPermissionRestored
    }

    @Synchronized
    fun exportPendingPermissionRecord(): PendingInstallRecord? {
        pruneExpiredPendingLocked()
        val art = pendingPermissionArtifact ?: return null
        return try {
            PendingInstallRecord(
                attemptId = art.attemptId,
                filePath = art.file.canonicalPath,
                expectedSha256 = art.expectedSha256.lowercase(Locale.ROOT),
                fileSize = art.fileSize,
                packageName = art.packageName,
                createdAtMs = art.createdAtMs
            )
        } catch (_: Exception) {
            null
        }
    }

    private fun isAttemptConsumedLocked(attemptId: String): Boolean {
        val cleanId = attemptId.trim()
        if (cleanId.isBlank()) return true
        if (consumedAttemptIds.contains(cleanId)) return true
        return try {
            pendingStore?.isConsumed(cleanId) == true
        } catch (_: Exception) {
            true
        }
    }

    @Synchronized
    fun restorePendingPermission(savedRecord: PendingInstallRecord? = null): VerifiedApkArtifact? {
        pruneExpiredPendingLocked()
        val existing = pendingPermissionArtifact
        if (existing != null) {
            if (!isAttemptConsumedLocked(existing.attemptId) && verifyArtifactIntegrity(existing)) {
                return existing
            }
            clearPendingPermission(existing)
            return null
        }

        val record = savedRecord ?: pendingStore?.load() ?: return null
        if (isAttemptConsumedLocked(record.attemptId)) {
            if (savedRecord == null) {
                pendingStore?.clear()
            }
            return null
        }
        if (record.attemptId.isBlank() ||
            record.filePath.isBlank() ||
            !SHA256_HEX_RE.matches(record.expectedSha256) ||
            record.fileSize <= 0L ||
            record.packageName != expectedPackageName ||
            !isWithinTtl(record.createdAtMs)
        ) {
            pendingStore?.clear()
            return null
        }

        val candidateFile = File(record.filePath)
        if (!isWithinPrivateUpdateDir(candidateFile)) {
            pendingStore?.clear()
            return null
        }

        val restored = VerifiedApkArtifact(
            attemptId = record.attemptId,
            file = candidateFile.canonicalFile,
            expectedSha256 = record.expectedSha256.lowercase(Locale.ROOT),
            fileSize = record.fileSize,
            packageName = record.packageName,
            createdAtMs = record.createdAtMs
        )
        if (!verifyArtifactIntegrity(restored)) {
            pendingStore?.clear()
            return null
        }

        pendingPermissionArtifact = restored
        pendingPermissionRestored = true
        retainedVerifiedPaths.add(restored.file.canonicalPath)
        pendingStore?.save(
            PendingInstallRecord(
                attemptId = restored.attemptId,
                filePath = restored.file.canonicalPath,
                expectedSha256 = restored.expectedSha256,
                fileSize = restored.fileSize,
                packageName = restored.packageName,
                createdAtMs = restored.createdAtMs
            )
        )
        return restored
    }

    @Synchronized
    fun getRetainedPathsSnapshot(): Set<String> = retainedVerifiedPaths.toSet()

    @Synchronized
    fun tryBeginAttempt(rawFileName: String, expectedSha256: String): ApkUpdateAttempt? {
        pruneExpiredPendingLocked()
        // A restored pending record without a settings callback must never permanently block new attempts (R3-M3).
        if (pendingPermissionArtifact != null && pendingPermissionRestored) {
            clearPendingPermission(pendingPermissionArtifact)
        }
        if (isDownloadingOrPending()) return null
        updateDir.mkdirs()

        val attemptId = UUID.randomUUID().toString()
        val cleaned = rawFileName
            .ifBlank { "FamilyHub-update.apk" }
            .replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .take(64)
        val safeName = if (cleaned.lowercase(Locale.ROOT).endsWith(".apk")) cleaned else "$cleaned.apk"

        val tempFile = File(updateDir, "$attemptId.tmp")
        val verifiedFile = File(updateDir, "verified-$attemptId-$safeName")
        val attempt = ApkUpdateAttempt(
            attemptId = attemptId,
            tempFile = tempFile,
            verifiedFile = verifiedFile,
            expectedSha256 = expectedSha256.trim().lowercase(Locale.ROOT)
        )
        activeAttempt = attempt
        return attempt
    }

    @Synchronized
    fun promoteVerified(attempt: ApkUpdateAttempt, actualSha256: String): VerifiedApkArtifact {
        if (activeAttempt?.attemptId != attempt.attemptId) {
            throw IllegalStateException("Update attempt is no longer active")
        }
        if (!actualSha256.equals(attempt.expectedSha256, ignoreCase = true)) {
            throw SecurityException("安装包 SHA-256 校验不匹配，已拒绝安装")
        }
        if (!attempt.tempFile.isFile || attempt.tempFile.length() <= 0L) {
            throw SecurityException("安装包临时文件缺失")
        }
        if (attempt.verifiedFile.exists()) {
            throw IllegalStateException("Unique verified APK path already exists")
        }
        if (!attempt.tempFile.renameTo(attempt.verifiedFile)) {
            throw IllegalStateException("无法固化已校验的安装包文件")
        }
        try {
            attempt.verifiedFile.setReadOnly()
        } catch (_: Exception) {
        }
        val artifact = VerifiedApkArtifact(
            attemptId = attempt.attemptId,
            file = attempt.verifiedFile,
            expectedSha256 = attempt.expectedSha256,
            fileSize = attempt.verifiedFile.length(),
            packageName = expectedPackageName,
            createdAtMs = clockMs()
        )
        retainedVerifiedPaths.add(attempt.verifiedFile.canonicalPath)
        activeAttempt = null
        pendingHandoffArtifact = artifact
        return artifact
    }

    @Synchronized
    fun abortAttempt(attempt: ApkUpdateAttempt) {
        try {
            if (attempt.tempFile.exists()) {
                attempt.tempFile.delete()
            }
        } catch (_: Exception) {
        }
        if (activeAttempt?.attemptId == attempt.attemptId) {
            activeAttempt = null
        }
    }

    @Synchronized
    fun markPendingPermission(artifact: VerifiedApkArtifact) {
        if (isAttemptConsumedLocked(artifact.attemptId)) {
            throw IllegalStateException("Install attempt already consumed")
        }
        if (pendingHandoffArtifact?.attemptId == artifact.attemptId) {
            pendingHandoffArtifact = null
        }
        pendingPermissionArtifact = artifact
        pendingPermissionRestored = false
        val canonPath = artifact.file.canonicalPath
        retainedVerifiedPaths.add(canonPath)
        pendingStore?.save(
            PendingInstallRecord(
                attemptId = artifact.attemptId,
                filePath = canonPath,
                expectedSha256 = artifact.expectedSha256.lowercase(Locale.ROOT),
                fileSize = artifact.fileSize,
                packageName = artifact.packageName,
                createdAtMs = artifact.createdAtMs
            )
        )
    }

    @Synchronized
    fun clearPendingPermission(artifact: VerifiedApkArtifact? = null) {
        if (artifact == null || pendingPermissionArtifact?.attemptId == artifact.attemptId) {
            pendingPermissionArtifact = null
            pendingPermissionRestored = false
        }
        if (artifact == null || pendingHandoffArtifact?.attemptId == artifact.attemptId) {
            pendingHandoffArtifact = null
        }
        pendingStore?.clear()
        // Keep artifact.file in retainedVerifiedPaths so a concurrent installer can never lose it.
    }

    @Synchronized
    fun verifyAndMarkHandedOff(artifact: VerifiedApkArtifact): Boolean {
        if (isAttemptConsumedLocked(artifact.attemptId)) {
            if (pendingHandoffArtifact?.attemptId == artifact.attemptId) {
                pendingHandoffArtifact = null
            }
            if (pendingPermissionArtifact?.attemptId == artifact.attemptId) {
                pendingPermissionArtifact = null
                pendingPermissionRestored = false
            }
            return false
        }
        if (!verifyArtifactIntegrity(artifact)) {
            clearPendingPermission(artifact)
            return false
        }
        // R1-M4: Require a successful durable, attempt-scoped consume BEFORE installer launch.
        // If persistence fails, fail closed so the installer is never launched without a durable
        // single-use consume marker.
        val store = pendingStore
        if (store != null) {
            val durablyConsumed = try {
                store.markConsumedAndClear(artifact.attemptId)
            } catch (_: Exception) {
                false
            }
            if (!durablyConsumed) {
                if (pendingHandoffArtifact?.attemptId == artifact.attemptId) {
                    pendingHandoffArtifact = null
                }
                if (pendingPermissionArtifact?.attemptId == artifact.attemptId) {
                    pendingPermissionArtifact = null
                    pendingPermissionRestored = false
                }
                return false
            }
        }
        consumedAttemptIds.add(artifact.attemptId)
        if (pendingHandoffArtifact?.attemptId == artifact.attemptId) {
            pendingHandoffArtifact = null
        }
        if (pendingPermissionArtifact?.attemptId == artifact.attemptId) {
            pendingPermissionArtifact = null
            pendingPermissionRestored = false
        }
        retainedVerifiedPaths.add(artifact.file.canonicalPath)
        return true
    }

    fun verifyArtifactIntegrity(artifact: VerifiedApkArtifact): Boolean {
        return try {
            if (artifact.packageName != expectedPackageName) return false
            if (!isWithinTtl(artifact.createdAtMs)) return false
            if (!isWithinPrivateUpdateDir(artifact.file)) return false
            if (!artifact.file.isFile) return false
            if (artifact.file.length() != artifact.fileSize) return false
            sha256File(artifact.file).equals(artifact.expectedSha256, ignoreCase = true)
        } catch (_: Exception) {
            false
        }
    }
}

object ApkSignatureVerifier {
    fun matchesInstalledSigner(
        expectedPackageName: String,
        installedCertDigests: Set<String>,
        archivePackageName: String?,
        archiveCertDigests: Set<String>
    ): Boolean {
        if (expectedPackageName.isBlank()) return false
        if (installedCertDigests.isEmpty() || archiveCertDigests.isEmpty()) return false
        if (archivePackageName != expectedPackageName) return false
        return archiveCertDigests == installedCertDigests
    }
}

enum class ApkInstallFlowOutcome {
    NO_PENDING,
    SETTINGS_REQUESTED,
    PENDING_AWAITING_PERMISSION,
    INSTALLER_LAUNCHED,
    PERMISSION_DENIED,
    VERIFICATION_FAILED,
    HANDOFF_PERSISTENCE_FAILED,
    DISCARDED_ORPHANED
}

/**
 * Activity-lifecycle controller for pending unknown-sources APK installation (R3-M3).
 * Coordinates restoration across Activity recreation, permission-result delivery,
 * safe first-resume preservation so an arriving Settings callback is never wiped prematurely,
 * bounded discard / clean replacement for orphaned records, and mandatory SHA-256 +
 * signing-certificate re-verification before installer launch.
 */
class ApkInstallFlowController(
    private val coordinator: ApkUpdateCoordinator,
    private val canRequestPackageInstalls: () -> Boolean,
    private val verifyApkSignature: (File) -> Boolean,
    private val launchSettings: () -> Unit,
    private val launchInstaller: (VerifiedApkArtifact) -> Unit,
    private val onPermissionDenied: () -> Unit = {},
    private val onVerificationFailed: (String) -> Unit = {}
) {
    @Volatile
    private var preservedOnFirstRecreatedResume: Boolean = false

    fun onActivityCreate(savedRecord: PendingInstallRecord?): VerifiedApkArtifact? {
        preservedOnFirstRecreatedResume = false
        return coordinator.restorePendingPermission(savedRecord)
    }

    fun onActivitySaveInstanceState(): PendingInstallRecord? {
        return coordinator.exportPendingPermissionRecord()
    }

    fun launchOrRequestPermission(artifact: VerifiedApkArtifact): ApkInstallFlowOutcome {
        preservedOnFirstRecreatedResume = false
        if (!canRequestPackageInstalls()) {
            coordinator.markPendingPermission(artifact)
            launchSettings()
            return ApkInstallFlowOutcome.SETTINGS_REQUESTED
        }
        return completeVerifiedInstall(artifact)
    }

    fun onInstallPermissionResult(): ApkInstallFlowOutcome {
        preservedOnFirstRecreatedResume = false
        val artifact = coordinator.restorePendingPermission() ?: return ApkInstallFlowOutcome.NO_PENDING
        if (!canRequestPackageInstalls()) {
            coordinator.clearPendingPermission(artifact)
            onPermissionDenied()
            return ApkInstallFlowOutcome.PERMISSION_DENIED
        }
        return completeVerifiedInstall(artifact)
    }

    fun onActivityResume(): ApkInstallFlowOutcome {
        val artifact = coordinator.getPendingPermissionArtifact() ?: return ApkInstallFlowOutcome.NO_PENDING
        if (!coordinator.isPendingPermissionRestored()) {
            return ApkInstallFlowOutcome.NO_PENDING
        }
        if (canRequestPackageInstalls()) {
            preservedOnFirstRecreatedResume = false
            return completeVerifiedInstall(artifact)
        }
        // R3-M3: After Activity recreation, the first onResume() can fire BEFORE the system
        // Settings permission callback (onInstallPermissionResult) is delivered. Preserve the
        // pending record on that first recreated onResume() so an arriving callback or a
        // subsequent return from Settings still completes the verified install. Bounded TTL
        // pruning and tryBeginAttempt() replacement ensure orphaned records never permanently
        // block future updates; a subsequent resume still without permission cleans up eagerly.
        if (!preservedOnFirstRecreatedResume) {
            preservedOnFirstRecreatedResume = true
            return ApkInstallFlowOutcome.PENDING_AWAITING_PERMISSION
        }
        preservedOnFirstRecreatedResume = false
        coordinator.clearPendingPermission(artifact)
        return ApkInstallFlowOutcome.DISCARDED_ORPHANED
    }

    private fun completeVerifiedInstall(artifact: VerifiedApkArtifact): ApkInstallFlowOutcome {
        preservedOnFirstRecreatedResume = false
        val integrityOk = coordinator.verifyArtifactIntegrity(artifact)
        if (!integrityOk) {
            coordinator.clearPendingPermission(artifact)
            onVerificationFailed("安装包文件完整性校验失败，已拒绝安装")
            return ApkInstallFlowOutcome.VERIFICATION_FAILED
        }
        val signerOk = verifyApkSignature(artifact.file)
        if (!signerOk) {
            coordinator.clearPendingPermission(artifact)
            onVerificationFailed("安装包签名或包名与当前应用不一致，已拒绝安装")
            return ApkInstallFlowOutcome.VERIFICATION_FAILED
        }
        val handoffOk = coordinator.verifyAndMarkHandedOff(artifact)
        if (!handoffOk) {
            onVerificationFailed("无法持久化安装交接状态，为防止重复安装已拒绝启动安装器")
            return ApkInstallFlowOutcome.HANDOFF_PERSISTENCE_FAILED
        }
        launchInstaller(artifact)
        return ApkInstallFlowOutcome.INSTALLER_LAUNCHED
    }
}

data class SharedFileItem(
    val file: File,
    val name: String,
    val mime: String,
    val size: Long
)

data class PendingShareBatch(
    val batchId: String,
    val items: List<SharedFileItem>
)

data class BatchRemovalResult(
    val cleared: Boolean,
    val batchId: String,
    val removedItems: List<SharedFileItem>,
    val remainingBatches: Int,
    val removedCount: Int = removedItems.size,
    val replayed: Boolean = false
)

/**
 * Thread-safe batch-ID-scoped queue for Android ACTION_SEND / ACTION_SEND_MULTIPLE imports (P0-12).
 * Prevents concurrent shares from overwriting in-progress reads or clearing newer batches,
 * allows exact byte-length verification before clearing a specific batchId, and maintains a
 * bounded idempotent receipt cache so retries after a lost bridge receipt replay the original
 * successful removal receipt instead of failing with cleared=false.
 */
class PendingShareBatchQueue(
    private val maxReceiptCacheSize: Int = DEFAULT_MAX_RECEIPT_CACHE_SIZE
) {
    companion object {
        const val DEFAULT_MAX_RECEIPT_CACHE_SIZE = 64
    }

    private val lock = Any()
    private val batches = ArrayDeque<PendingShareBatch>()
    private val recentClearedReceipts = LinkedHashMap<String, Int>()

    fun enqueue(items: List<SharedFileItem>, batchId: String = UUID.randomUUID().toString()): PendingShareBatch {
        val batch = PendingShareBatch(batchId = batchId, items = items.toList())
        synchronized(lock) {
            recentClearedReceipts.remove(batch.batchId)
            batches.addLast(batch)
        }
        return batch
    }

    fun peek(): PendingShareBatch? = synchronized(lock) { batches.firstOrNull() }

    fun isNotEmpty(): Boolean = synchronized(lock) { batches.isNotEmpty() }

    fun size(): Int = synchronized(lock) { batches.size }

    fun readChunk(batchId: String?, index: Int, offset: Long, length: Int): ByteArray? {
        if (index < 0 || offset < 0L || length <= 0) return null
        val batch = synchronized(lock) {
            if (!batchId.isNullOrBlank()) {
                batches.firstOrNull { it.batchId == batchId }
            } else {
                batches.firstOrNull()
            }
        } ?: return null
        if (index >= batch.items.size) return null
        val item = batch.items[index]
        val file = item.file
        if (!file.exists()) return null
        val actualLen = file.length()
        if (offset >= actualLen) return null
        val toRead = minOf(length.toLong(), actualLen - offset, 1024L * 1024L).toInt()
        if (toRead <= 0) return null
        val buf = ByteArray(toRead)
        java.io.RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            raf.readFully(buf)
        }
        return buf
    }

    private fun recordClearedReceiptLocked(batchId: String, removedCount: Int) {
        if (maxReceiptCacheSize <= 0) return
        recentClearedReceipts.remove(batchId)
        recentClearedReceipts[batchId] = removedCount
        while (recentClearedReceipts.size > maxReceiptCacheSize) {
            val oldestKey = recentClearedReceipts.entries.iterator().next().key
            recentClearedReceipts.remove(oldestKey)
        }
    }

    /**
     * Strictly removes ONLY the batch matching a non-blank batchId and returns a receipt
     * with removed items, removed count, and remaining batch count. Replays the cached
     * idempotent success receipt when a recently cleared batchId is retried after a lost
     * bridge reply. Never wipes or pops the queue when batchId is missing or unmatched (P0-12).
     */
    fun removeBatchStrict(batchId: String?): BatchRemovalResult {
        val cleanId = batchId?.trim() ?: ""
        synchronized(lock) {
            if (cleanId.isBlank()) {
                return BatchRemovalResult(
                    cleared = false,
                    batchId = "",
                    removedItems = emptyList(),
                    remainingBatches = batches.size,
                    removedCount = 0,
                    replayed = false
                )
            }
            val idx = batches.indexOfFirst { it.batchId == cleanId }
            if (idx < 0) {
                val cachedCount = recentClearedReceipts[cleanId]
                if (cachedCount != null) {
                    return BatchRemovalResult(
                        cleared = true,
                        batchId = cleanId,
                        removedItems = emptyList(),
                        remainingBatches = batches.size,
                        removedCount = cachedCount,
                        replayed = true
                    )
                }
                return BatchRemovalResult(
                    cleared = false,
                    batchId = cleanId,
                    removedItems = emptyList(),
                    remainingBatches = batches.size,
                    removedCount = 0,
                    replayed = false
                )
            }
            val removed = batches.removeAt(idx)
            recordClearedReceiptLocked(cleanId, removed.items.size)
            return BatchRemovalResult(
                cleared = true,
                batchId = cleanId,
                removedItems = removed.items,
                remainingBatches = batches.size,
                removedCount = removed.items.size,
                replayed = false
            )
        }
    }

    /**
     * Removes ONLY the batch matching batchId and returns its items so callers can delete
     * backing temp files safely off the main thread. Refuses blank batchId to prevent wiping
     * an unrelated queued batch.
     */
    fun removeBatch(batchId: String?): List<SharedFileItem> {
        return removeBatchStrict(batchId).removedItems
    }
}

/**
 * M3 Hardening: Strict native authorization guard for clearing Android push credentials.
 *  - configureNotifications(clearCredentials=true) MUST provide an explicit valid clearance basis:
 *      (a) clearReason == "server_revoked" AND strict boolean serverRevocationConfirmed == true, OR
 *      (b) clearReason == "confirmed_unregistered" AND native state is truly unregistered with blank deviceId.
 *      Missing or non-boolean serverRevocationConfirmed is ALWAYS rejected (never default-allowed).
 *  - Account-switch local isolation is handled through a separate, auditable method
 *    (isolateAccountNotifications) requiring exact expectedDeviceId match.
 */
data class NotificationClearDecision(
    val allowed: Boolean,
    val error: String = "",
    val auditReason: String = ""
)

object NotificationClearGuard {
    const val REASON_SERVER_REVOKED = "server_revoked"
    const val REASON_CONFIRMED_UNREGISTERED = "confirmed_unregistered"
    const val REASON_ACCOUNT_SWITCH_ISOLATION = "account_switch_isolation"

    fun authorizeCredentialClear(
        clearReason: String?,
        serverRevocationConfirmedRaw: Any?,
        isLocallyRegistered: Boolean,
        localDeviceId: String
    ): NotificationClearDecision {
        val reason = clearReason?.trim() ?: ""
        val trimmedLocalId = localDeviceId.trim()
        val hasExplicitConfirmedTrue = serverRevocationConfirmedRaw is Boolean && serverRevocationConfirmedRaw

        if (reason == REASON_SERVER_REVOKED) {
            return if (hasExplicitConfirmedTrue) {
                NotificationClearDecision(allowed = true, auditReason = REASON_SERVER_REVOKED)
            } else {
                NotificationClearDecision(allowed = false, error = "server_revocation_unconfirmed")
            }
        }
        if (reason == REASON_CONFIRMED_UNREGISTERED) {
            return if (!isLocallyRegistered && trimmedLocalId.isEmpty()) {
                NotificationClearDecision(allowed = true, auditReason = REASON_CONFIRMED_UNREGISTERED)
            } else {
                NotificationClearDecision(allowed = false, error = "local_credentials_present")
            }
        }
        // Backward-safe strictness: if reason is omitted, STILL require explicit boolean true (missing is rejected!)
        if (reason.isEmpty() && hasExplicitConfirmedTrue) {
            return NotificationClearDecision(allowed = true, auditReason = REASON_SERVER_REVOKED)
        }
        return NotificationClearDecision(allowed = false, error = "missing_clear_credentials_basis")
    }

    fun authorizeAccountSwitchIsolation(
        reason: String?,
        expectedDeviceId: String?,
        localDeviceId: String
    ): NotificationClearDecision {
        val cleanReason = reason?.trim() ?: ""
        if (cleanReason != REASON_ACCOUNT_SWITCH_ISOLATION) {
            return NotificationClearDecision(allowed = false, error = "invalid_isolation_reason")
        }
        val expected = expectedDeviceId?.trim() ?: ""
        val actual = localDeviceId.trim()
        if (expected.isEmpty() || actual.isEmpty() || expected != actual) {
            return NotificationClearDecision(allowed = false, error = "isolation_device_mismatch")
        }
        return NotificationClearDecision(allowed = true, auditReason = REASON_ACCOUNT_SWITCH_ISOLATION)
    }
}
