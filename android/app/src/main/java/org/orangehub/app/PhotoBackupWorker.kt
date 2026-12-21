package org.orangehub.app

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Log
import android.content.SharedPreferences
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewFeature
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

class PhotoBackupWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : Worker(appContext, workerParams) {

    @Volatile
    private var activeHandle: BackupCancellationHandle? = null

    @Volatile
    private var lastFullActiveCheckNs: Long = 0L

    sealed class ServerCredentialValidation {
        data class Valid(val serverEmail: String) : ServerCredentialValidation()
        data class Rejected(
            val httpStatus: Int,
            val reasonCode: String,
            val userMessage: String,
            val statusMessage: String = AUTH_EXPIRED_STATUS
        ) : ServerCredentialValidation()
        data class TransientError(
            val httpStatus: Int?,
            val detail: String
        ) : ServerCredentialValidation()
    }

    internal class ImmichAuthRejectedException(
        val httpStatus: Int,
        val userMessage: String,
        val statusMessage: String = AUTH_EXPIRED_STATUS,
        val reasonCode: String = "http_$httpStatus"
    ) : RuntimeException(userMessage)

    internal class TransientHttpException(
        val httpStatus: Int,
        val detailMessage: String
    ) : IOException("HTTP $httpStatus: $detailMessage")

    internal data class FriendlyBackupError(
        val category: String,
        val statusText: String,
        val userMessage: String,
        val technicalDetail: String,
        val retryable: Boolean
    ) {
        fun formatLastError(): String {
            val raw = technicalDetail.trim()
            return if (raw.isNotEmpty() && raw != userMessage) {
                "$userMessage\n[detail] $raw"
            } else {
                userMessage
            }
        }
    }

    internal enum class PreflightAction {
        PROCEED,
        AUTH_REVOKED_STOP,
        AUTH_REVOCATION_FAILED,
        TRANSIENT_RETRY
    }

    internal data class PreflightDecision(
        val action: PreflightAction,
        val statusMessage: String = "",
        val detail: String = "",
        val reasonCode: String = "",
        val revocationPersisted: Boolean = true
    )

    companion object {
        private const val TAG = "PhotoBackupWorker"
        const val ACTION_STATUS_CHANGED = "${BuildConfig.APPLICATION_ID}.PHOTO_BACKUP_STATUS"
        private const val PERIODIC_WORK_NAME = "family_hub_photo_backup_periodic"
        private const val ONETIME_WORK_NAME = "family_hub_photo_backup_now"
        private const val REVOCATION_RETRY_WORK_NAME = "family_hub_photo_backup_revocation_retry"

        internal const val KEY_INPUT_GENERATION = "expected_generation"
        internal const val KEY_INPUT_BINDING = "expected_binding"
        internal const val KEY_INPUT_REQUIRE_ENABLED = "require_enabled"
        internal const val KEY_INPUT_REVOCATION_ONLY = "revocation_only"
        internal const val KEY_INPUT_REVOCATION_STATUS = "revocation_status"
        internal const val KEY_INPUT_REVOCATION_ERROR = "revocation_error"

        internal const val AUTH_EXPIRED_STATUS = "云相册授权已失效，自动备份已停止"
        internal const val SCOPE_RECONFIG_REQUIRED_STATUS = "云相册密钥缺少 user.read 权限，自动备份已停止"
        internal const val REVOCATION_PERSIST_FAILED_STATUS = "云相册授权已停止，但本地凭证持久化撤销失败，正在自动重试"

        internal val DEFAULT_RETRY_DELAYS_MS = longArrayOf(2_000L, 5_000L, 12_000L)
        internal val UPLOAD_RETRY_DELAYS_MS = longArrayOf(2_000L, 6_000L, 15_000L)

        internal fun isTransientHttpStatus(statusCode: Int): Boolean {
            return statusCode == 408 ||
                statusCode == 429 ||
                statusCode == 500 ||
                statusCode == 502 ||
                statusCode == 503 ||
                statusCode == 504
        }

        internal fun isTransientNetworkFailure(t: Throwable): Boolean {
            if (t is BackupGenerationAbortedException ||
                t is ImmichAuthRejectedException ||
                t is SecurityException
            ) {
                return false
            }
            var cur: Throwable? = t
            var depth = 0
            while (cur != null && depth < 8) {
                when (cur) {
                    is TransientHttpException,
                    is UnknownHostException,
                    is SocketTimeoutException,
                    is ConnectException,
                    is NoRouteToHostException,
                    is SocketException,
                    is EOFException,
                    is InterruptedIOException,
                    is SSLException -> return true
                }
                val msg = (cur.message ?: "").lowercase(Locale.ROOT)
                if (msg.contains("unable to resolve host") ||
                    msg.contains("no address associated with hostname") ||
                    msg.contains("eai_nodata") ||
                    msg.contains("timed out") ||
                    msg.contains("timeout") ||
                    msg.contains("failed to connect") ||
                    msg.contains("connection reset") ||
                    msg.contains("connection abort") ||
                    msg.contains("broken pipe") ||
                    msg.contains("unexpected eof") ||
                    msg.contains("network is unreachable") ||
                    msg.contains("software caused connection abort") ||
                    msg.contains("http 502") ||
                    msg.contains("http 503") ||
                    msg.contains("http 504") ||
                    msg.contains("http 500") ||
                    msg.contains("http 429") ||
                    msg.contains("http 408")
                ) {
                    return true
                }
                cur = cur.cause
                depth++
            }
            return false
        }

        internal fun classifyBackupError(t: Throwable): FriendlyBackupError {
            var cur: Throwable? = t
            var depth = 0
            var transientHttp: TransientHttpException? = null
            var isDns = false
            var isConnOrTimeout = false
            while (cur != null && depth < 8) {
                when (cur) {
                    is TransientHttpException -> transientHttp = cur
                    is UnknownHostException -> isDns = true
                    is SocketTimeoutException,
                    is ConnectException,
                    is NoRouteToHostException,
                    is SocketException,
                    is EOFException,
                    is InterruptedIOException,
                    is SSLException -> isConnOrTimeout = true
                }
                cur = cur.cause
                depth++
            }
            val rawDetail = (t.message ?: t.javaClass.simpleName).trim()
            if (transientHttp != null) {
                return FriendlyBackupError(
                    category = "server_busy",
                    statusText = "云相册服务暂时繁忙，稍后将自动续传",
                    userMessage = "云相册服务暂时繁忙（HTTP ${transientHttp.httpStatus}），已完成进度已保留，稍后将自动续传。",
                    technicalDetail = rawDetail,
                    retryable = true
                )
            }
            if (isDns) {
                return FriendlyBackupError(
                    category = "dns",
                    statusText = "网络暂时不稳定，已暂停等待自动续传",
                    userMessage = "暂时无法解析云相册域名（切网、锁屏省电或代理波动可能导致），已上传内容已保留，恢复网络后会自动续传。",
                    technicalDetail = rawDetail,
                    retryable = true
                )
            }
            if (isConnOrTimeout) {
                return FriendlyBackupError(
                    category = "network",
                    statusText = "网络波动，已暂停等待自动续传",
                    userMessage = "上传连接暂时中断或超时，已上传内容已保留，恢复稳定网络后会自动续传。",
                    technicalDetail = rawDetail,
                    retryable = true
                )
            }
            return classifyBackupErrorDetail(rawDetail)
        }

        internal fun classifyBackupErrorDetail(detail: String): FriendlyBackupError {
            val raw = detail.trim()
            val lower = raw.lowercase(Locale.ROOT)
            return when {
                lower.contains("unable to resolve host") ||
                    lower.contains("no address associated with hostname") ||
                    lower.contains("eai_nodata") ||
                    lower.contains("unknownhost") -> FriendlyBackupError(
                    category = "dns",
                    statusText = "网络暂时不稳定，已暂停等待自动续传",
                    userMessage = "暂时无法解析云相册域名（切网、锁屏省电或代理波动可能导致），已上传内容已保留，恢复网络后会自动续传。",
                    technicalDetail = raw,
                    retryable = true
                )
                lower.contains("http 502") ||
                    lower.contains("http 503") ||
                    lower.contains("http 504") ||
                    lower.contains("http 500") ||
                    lower.contains("http 429") ||
                    lower.contains("http 408") -> FriendlyBackupError(
                    category = "server_busy",
                    statusText = "云相册服务暂时繁忙，稍后将自动续传",
                    userMessage = "云相册服务暂时响应异常，已完成进度已保留，稍后将自动续传。",
                    technicalDetail = raw,
                    retryable = true
                )
                lower.contains("timed out") ||
                    lower.contains("timeout") ||
                    lower.contains("failed to connect") ||
                    lower.contains("connection reset") ||
                    lower.contains("broken pipe") ||
                    lower.contains("unexpected eof") ||
                    lower.contains("network") ||
                    lower.contains("socket") -> FriendlyBackupError(
                    category = "network",
                    statusText = "网络波动，已暂停等待自动续传",
                    userMessage = "上传连接暂时中断或超时，已上传内容已保留，恢复稳定网络后会自动续传。",
                    technicalDetail = raw,
                    retryable = true
                )
                else -> FriendlyBackupError(
                    category = "unknown",
                    statusText = "备份暂时暂停，稍后将自动重试",
                    userMessage = "备份遇到临时异常，已完成进度已保留，可稍后自动续传或手动重试。",
                    technicalDetail = raw.ifEmpty { "未知错误" },
                    retryable = true
                )
            }
        }

        internal fun interruptibleSleep(durationMs: Long, isStillActive: () -> Boolean) {
            if (durationMs <= 0L) {
                if (!isStillActive()) throw BackupGenerationAbortedException()
                return
            }
            val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(durationMs)
            while (true) {
                if (!isStillActive()) {
                    throw BackupGenerationAbortedException()
                }
                val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime())
                if (remainingMs <= 0L) break
                try {
                    Thread.sleep(minOf(remainingMs, 200L))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw BackupGenerationAbortedException()
                }
            }
        }

        internal fun <T> executeWithTransientRetry(
            retryDelaysMs: LongArray = DEFAULT_RETRY_DELAYS_MS,
            isStillActive: () -> Boolean,
            sleepFn: (Long) -> Unit = { ms -> interruptibleSleep(ms, isStillActive) },
            onRetryWait: (attempt: Int, maxAttempts: Int, delayMs: Long, error: Throwable) -> Unit = { _, _, _, _ -> },
            block: () -> T
        ): T {
            var attempt = 0
            while (true) {
                if (!isStillActive()) {
                    throw BackupGenerationAbortedException()
                }
                try {
                    return block()
                } catch (e: BackupGenerationAbortedException) {
                    throw e
                } catch (e: ImmichAuthRejectedException) {
                    throw e
                } catch (e: SecurityException) {
                    throw e
                } catch (e: Exception) {
                    if (!isStillActive()) {
                        throw BackupGenerationAbortedException()
                    }
                    if (!isTransientNetworkFailure(e) || attempt >= retryDelaysMs.size) {
                        throw e
                    }
                    val delayMs = retryDelaysMs[attempt]
                    attempt++
                    onRetryWait(attempt, retryDelaysMs.size, delayMs, e)
                    sleepFn(delayMs)
                }
            }
        }

        internal fun isMissingUserReadPermissionError(statusCode: Int, bodyText: String): Boolean {
            if (statusCode != 403) return false
            val raw = bodyText.trim()
            val extractedMsg = try {
                val obj = JSONObject(raw)
                obj.optString("message", raw)
            } catch (_: Exception) {
                raw
            }
            val lower = "$extractedMsg $raw".lowercase(Locale.ROOT)
            if (lower.contains("user.read")) return true
            if (lower.contains("permission") && (
                    lower.contains("missing") ||
                        lower.contains("required") ||
                        lower.contains("insufficient") ||
                        lower.contains("scope")
                    )
            ) {
                return true
            }
            return false
        }

        /**
         * Authoritative server-side credential & account identity validation against Immich
         * GET /api/users/me.
         *  - HTTP 200 with matching user email -> Valid
         *  - HTTP 401 / 403 or mismatched user account/binding -> Rejected
         *  - Network/timeout/DNS/HTTP 5xx/other transient issues -> TransientError (never wipes config)
         */
        internal fun validateCredentialsAgainstServer(
            usersMeUrl: URL,
            apiKey: String,
            expectedBinding: String,
            handle: BackupCancellationHandle,
            isStillActive: () -> Boolean
        ): ServerCredentialValidation {
            val resp = try {
                BackupHttpExecutor.executeJsonGet(
                    targetUrl = usersMeUrl,
                    apiKey = apiKey,
                    handle = handle,
                    isStillActive = isStillActive
                )
            } catch (e: BackupGenerationAbortedException) {
                throw e
            } catch (e: Exception) {
                return ServerCredentialValidation.TransientError(
                    httpStatus = null,
                    detail = e.message ?: "network_error"
                )
            }

            return when (resp.statusCode) {
                200 -> {
                    val obj = try {
                        JSONObject(resp.bodyText)
                    } catch (_: Exception) {
                        return ServerCredentialValidation.TransientError(
                            httpStatus = 200,
                            detail = "invalid_json_response"
                        )
                    }
                    val serverEmail = obj.optString("email", "").trim().lowercase(Locale.ROOT)
                    if (serverEmail.isBlank()) {
                        return ServerCredentialValidation.TransientError(
                            httpStatus = 200,
                            detail = "missing_user_email"
                        )
                    }
                    val normExpected = expectedBinding.trim().lowercase(Locale.ROOT)
                    if (normExpected.isNotBlank() && !serverEmail.equals(normExpected, ignoreCase = true)) {
                        ServerCredentialValidation.Rejected(
                            httpStatus = 200,
                            reasonCode = "account_mismatch",
                            userMessage = "云相册账号不匹配（当前密钥属于其他账号），自动备份已停止，请重新绑定"
                        )
                    } else {
                        ServerCredentialValidation.Valid(serverEmail)
                    }
                }
                401 -> ServerCredentialValidation.Rejected(
                    httpStatus = 401,
                    reasonCode = "http_401",
                    userMessage = "云相册授权已失效（HTTP 401），自动备份已停止，请重新登录并开启",
                    statusMessage = AUTH_EXPIRED_STATUS
                )
                403 -> if (isMissingUserReadPermissionError(403, resp.bodyText)) {
                    ServerCredentialValidation.Rejected(
                        httpStatus = 403,
                        reasonCode = "missing_user_read_permission",
                        userMessage = "当前云相册密钥缺少 user.read 权限（无法校验账号身份），自动备份已停止；请在 Immich 中为该 API 密钥添加 user.read 权限后重新绑定",
                        statusMessage = SCOPE_RECONFIG_REQUIRED_STATUS
                    )
                } else {
                    ServerCredentialValidation.Rejected(
                        httpStatus = 403,
                        reasonCode = "http_403",
                        userMessage = "云相册授权已失效（HTTP 403），自动备份已停止，请重新登录并开启",
                        statusMessage = AUTH_EXPIRED_STATUS
                    )
                }
                else -> ServerCredentialValidation.TransientError(
                    httpStatus = resp.statusCode,
                    detail = "HTTP ${resp.statusCode}"
                )
            }
        }

        /**
         * Shared authoritative-rejection enforcement seam used by BOTH preflight validation
         * and mid-run dedup/upload 401/403 handling (R1-M2).
         * Always stops transfers immediately; if durable persistence (authStore + SharedPreferences)
         * fails, surfaces AUTH_REVOCATION_FAILED and schedules a generation-scoped revocation retry
         * instead of falsely reporting a clean AUTH_REVOKED_STOP success.
         */
        internal fun enforceAuthoritativeAuthRejection(
            statusMessage: String,
            userMessage: String,
            reasonCode: String,
            handle: BackupCancellationHandle,
            revokeMatchingGeneration: (statusText: String, errorText: String) -> PhotoBackupPrefs.RevocationResult?,
            cancelAllScheduledWork: () -> Unit,
            scheduleRevocationRetry: (statusText: String, errorText: String) -> Unit = { _, _ -> },
            notifyStatusChanged: () -> Unit = {}
        ): PreflightDecision {
            handle.cancel()
            val revoked = revokeMatchingGeneration(statusMessage, userMessage)
            if (revoked == null) {
                return PreflightDecision(
                    action = PreflightAction.AUTH_REVOKED_STOP,
                    statusMessage = statusMessage,
                    detail = userMessage,
                    reasonCode = reasonCode,
                    revocationPersisted = true
                )
            }
            cancelAllScheduledWork()
            if (!revoked.persisted) {
                scheduleRevocationRetry(statusMessage, userMessage)
                notifyStatusChanged()
                return PreflightDecision(
                    action = PreflightAction.AUTH_REVOCATION_FAILED,
                    statusMessage = REVOCATION_PERSIST_FAILED_STATUS,
                    detail = "$userMessage（本地凭证持久化撤销失败，已停止传输并安排自动重试撤销）",
                    reasonCode = "revocation_persistence_failed",
                    revocationPersisted = false
                )
            }
            notifyStatusChanged()
            return PreflightDecision(
                action = PreflightAction.AUTH_REVOKED_STOP,
                statusMessage = statusMessage,
                detail = userMessage,
                reasonCode = reasonCode,
                revocationPersisted = true
            )
        }

        /**
         * Pure-JVM testable preflight validation + revocation seam used by PhotoBackupWorker.doWork().
         * On authoritative server rejection (401/403 or mismatched account), durably revokes & disables
         * backup for the matching generation, cancels periodic & one-time work, and signals clean stop
         * ONLY if durable persistence succeeded; otherwise surfaces AUTH_REVOCATION_FAILED and schedules
         * a generation-scoped revocation retry.
         * On transient error, preserves credentials & config untouched and signals Result.retry().
         */
        internal fun preflightValidateAndEnforceServerAuth(
            usersMeUrl: URL,
            apiKey: String,
            expectedBinding: String,
            handle: BackupCancellationHandle,
            isStillActive: () -> Boolean,
            revokeMatchingGeneration: (statusText: String, errorText: String) -> PhotoBackupPrefs.RevocationResult?,
            cancelAllScheduledWork: () -> Unit,
            scheduleRevocationRetry: (statusText: String, errorText: String) -> Unit = { _, _ -> },
            notifyStatusChanged: () -> Unit = {}
        ): PreflightDecision {
            val validation = validateCredentialsAgainstServer(
                usersMeUrl = usersMeUrl,
                apiKey = apiKey,
                expectedBinding = expectedBinding,
                handle = handle,
                isStillActive = isStillActive
            )
            if (handle.isCancelled || !isStillActive()) {
                handle.cancel()
                throw BackupGenerationAbortedException()
            }
            return when (validation) {
                is ServerCredentialValidation.Valid -> PreflightDecision(PreflightAction.PROCEED)
                is ServerCredentialValidation.Rejected -> enforceAuthoritativeAuthRejection(
                    statusMessage = validation.statusMessage,
                    userMessage = validation.userMessage,
                    reasonCode = validation.reasonCode,
                    handle = handle,
                    revokeMatchingGeneration = revokeMatchingGeneration,
                    cancelAllScheduledWork = cancelAllScheduledWork,
                    scheduleRevocationRetry = scheduleRevocationRetry,
                    notifyStatusChanged = notifyStatusChanged
                )
                is ServerCredentialValidation.TransientError -> PreflightDecision(
                    action = PreflightAction.TRANSIENT_RETRY,
                    statusMessage = "暂时无法连接云相册，稍后将自动重试",
                    detail = validation.detail
                )
            }
        }

        internal fun preflightValidateWithPrefs(
            prefs: SharedPreferences,
            authStore: BackupAuthorizationStore,
            usersMeUrl: URL,
            apiKey: String,
            expectedGen: Long,
            expectedBinding: String,
            requireEnabled: Boolean,
            handle: BackupCancellationHandle,
            cancelAllScheduledWork: () -> Unit,
            scheduleRevocationRetry: (statusText: String, errorText: String) -> Unit = { _, _ -> },
            notifyStatusChanged: () -> Unit = {}
        ): PreflightDecision {
            return preflightValidateAndEnforceServerAuth(
                usersMeUrl = usersMeUrl,
                apiKey = apiKey,
                expectedBinding = expectedBinding,
                handle = handle,
                isStillActive = {
                    PhotoBackupPrefs.isGenerationActive(
                        p = prefs,
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding,
                        requireEnabled = requireEnabled,
                        expectedApiKey = apiKey,
                        authStore = authStore
                    )
                },
                revokeMatchingGeneration = { statusText, errorText ->
                    PhotoBackupPrefs.clearCredentialsAndDisableIfGenerationMatches(
                        p = prefs,
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding,
                        lastStatus = statusText,
                        lastError = errorText,
                        authStore = authStore
                    )
                },
                cancelAllScheduledWork = cancelAllScheduledWork,
                scheduleRevocationRetry = scheduleRevocationRetry,
                notifyStatusChanged = notifyStatusChanged
            )
        }

        internal fun handleMidRunAuthRejectionWithPrefs(
            prefs: SharedPreferences,
            authStore: BackupAuthorizationStore,
            exception: ImmichAuthRejectedException,
            expectedGen: Long,
            expectedBinding: String,
            handle: BackupCancellationHandle,
            cancelAllScheduledWork: () -> Unit,
            scheduleRevocationRetry: (statusText: String, errorText: String) -> Unit = { _, _ -> },
            notifyStatusChanged: () -> Unit = {}
        ): PreflightDecision {
            return enforceAuthoritativeAuthRejection(
                statusMessage = exception.statusMessage,
                userMessage = exception.userMessage,
                reasonCode = exception.reasonCode,
                handle = handle,
                revokeMatchingGeneration = { statusText, errorText ->
                    PhotoBackupPrefs.clearCredentialsAndDisableIfGenerationMatches(
                        p = prefs,
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding,
                        lastStatus = statusText,
                        lastError = errorText,
                        authStore = authStore
                    )
                },
                cancelAllScheduledWork = cancelAllScheduledWork,
                scheduleRevocationRetry = scheduleRevocationRetry,
                notifyStatusChanged = notifyStatusChanged
            )
        }

        /**
         * Pure-JVM testable generation-scoped revocation retry execution (R1-M2).
         * NEVER uploads, NEVER scans MediaStore, and NEVER revokes or clears a newer account.
         */
        internal fun executeGenerationScopedRevocationRetry(
            prefs: SharedPreferences,
            authStore: BackupAuthorizationStore,
            expectedGen: Long,
            expectedBinding: String,
            lastStatus: String,
            lastError: String,
            cancelBackupWork: () -> Unit,
            notifyStatusChanged: () -> Unit = {}
        ): PhotoBackupPrefs.RevocationRetryOutcome {
            val outcome = PhotoBackupPrefs.retryDurableRevocationForGeneration(
                p = prefs,
                expectedGeneration = expectedGen,
                expectedBinding = expectedBinding,
                lastStatus = lastStatus,
                lastError = lastError,
                authStore = authStore
            )
            when (outcome) {
                PhotoBackupPrefs.RevocationRetryOutcome.REVOKED_PERSISTED -> {
                    cancelBackupWork()
                    notifyStatusChanged()
                }
                PhotoBackupPrefs.RevocationRetryOutcome.RETRY_NEEDED -> {
                    cancelBackupWork()
                    notifyStatusChanged()
                }
                PhotoBackupPrefs.RevocationRetryOutcome.ALREADY_REVOKED,
                PhotoBackupPrefs.RevocationRetryOutcome.SUPERSEDED_NO_OP -> Unit
            }
            return outcome
        }

        fun scheduleRevocationRetry(
            ctx: Context,
            expectedGeneration: Long,
            expectedBinding: String,
            lastStatus: String,
            lastError: String
        ) {
            if (expectedGeneration <= 0L || expectedBinding.isBlank()) return
            val input = Data.Builder()
                .putBoolean(KEY_INPUT_REVOCATION_ONLY, true)
                .putLong(KEY_INPUT_GENERATION, expectedGeneration)
                .putString(KEY_INPUT_BINDING, expectedBinding.trim().lowercase(Locale.ROOT))
                .putString(KEY_INPUT_REVOCATION_STATUS, lastStatus)
                .putString(KEY_INPUT_REVOCATION_ERROR, lastError)
                .build()
            val req = OneTimeWorkRequestBuilder<PhotoBackupWorker>()
                .setInputData(input)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
                .build()
            WorkManager.getInstance(ctx).enqueueUniqueWork(
                REVOCATION_RETRY_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                req
            )
        }

        @Volatile
        internal var secureChannelSupportChecker: () -> Boolean = {
            try {
                WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
            } catch (_: Throwable) {
                false
            }
        }

        fun isSecureChannelSupported(): Boolean {
            return try {
                secureChannelSupportChecker()
            } catch (_: Throwable) {
                false
            }
        }

        /** 删除记录查询只允许发往本应用固定的 Hub 源站与固定路径（HTTPS、默认端口、无凭据）。 */
        fun validateTrustedHubUrl(rawUrl: String): String {
            val parsed = try {
                URL(rawUrl.trim())
            } catch (_: Exception) {
                throw SecurityException("Invalid hub URL")
            }
            val scheme = parsed.protocol?.lowercase(Locale.ROOT) ?: ""
            val host = parsed.host?.lowercase(Locale.ROOT) ?: ""
            val port = parsed.port
            if (scheme != "https" ||
                BuildConfig.HUB_BASE_HOST.isBlank() ||
                !host.equals(BuildConfig.HUB_BASE_HOST, ignoreCase = true) ||
                (port != -1 && port != 443) ||
                !parsed.userInfo.isNullOrEmpty() ||
                parsed.path != DeletedChecksumGate.CHECK_PATH ||
                parsed.query != null
            ) {
                throw SecurityException("Untrusted hub origin: $host")
            }
            return "${OriginGuard.BASE_URL}${DeletedChecksumGate.CHECK_PATH}"
        }

        fun validateTrustedPhotosServerUrl(rawUrl: String): String {
            if (!BuildConfig.IMMICH_ENABLED || PhotoBackupPrefs.DEFAULT_PHOTOS_HOST.isBlank()) {
                throw SecurityException("Photos backup module is disabled")
            }
            val parsed = try {
                URL(rawUrl.trim())
            } catch (_: Exception) {
                throw SecurityException("Invalid photos server URL")
            }
            val scheme = parsed.protocol?.lowercase(Locale.ROOT) ?: ""
            val host = parsed.host?.lowercase(Locale.ROOT) ?: ""
            val port = parsed.port
            if (scheme != "https" ||
                !host.equals(PhotoBackupPrefs.DEFAULT_PHOTOS_HOST, ignoreCase = true) ||
                (port != -1 && port != 443) ||
                !parsed.userInfo.isNullOrEmpty()
            ) {
                throw SecurityException("Untrusted photos server origin: $host")
            }
            return PhotoBackupPrefs.DEFAULT_PHOTOS_URL
        }

        fun hasMediaPermission(ctx: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val img = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
                val vid = ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
                val partial = if (Build.VERSION.SDK_INT >= 34) {
                    ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED
                } else false
                img || vid || partial
            } else {
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
            }
        }

        fun cancelAllWork(ctx: Context) {
            ActiveBackupRegistry.cancelAll()
            PhotoBackupPrefs.clearScheduledPeriodicState(ctx)
            val wm = WorkManager.getInstance(ctx)
            wm.cancelUniqueWork(PERIODIC_WORK_NAME)
            wm.cancelUniqueWork(ONETIME_WORK_NAME)
        }

        fun failClosedWithoutSecureChannel(ctx: Context): PhotoBackupPrefs.RevocationResult {
            val rev = PhotoBackupPrefs.clearCredentialsAndDisable(ctx)
            cancelAllWork(ctx)
            return rev
        }

        fun syncSchedule(ctx: Context) {
            if (!BuildConfig.IMMICH_ENABLED || PhotoBackupPrefs.DEFAULT_PHOTOS_HOST.isBlank()) {
                cancelAllWork(ctx)
                return
            }
            if (PhotoBackupPrefs.isFailClosedBlocked(ctx)) {
                cancelAllWork(ctx)
                return
            }
            val plan = PhotoBackupPrefs.decidePeriodicSync(ctx, isSecureChannelSupported())
            val snap = plan.snapshot
            when (plan.action) {
                PhotoBackupPrefs.PeriodicSyncAction.FAIL_CLOSED_CANCEL -> {
                    failClosedWithoutSecureChannel(ctx)
                    return
                }
                PhotoBackupPrefs.PeriodicSyncAction.CANCEL -> {
                    cancelAllWork(ctx)
                    return
                }
                PhotoBackupPrefs.PeriodicSyncAction.REPLACE_LEGACY,
                PhotoBackupPrefs.PeriodicSyncAction.REPLACE_GENERATION,
                PhotoBackupPrefs.PeriodicSyncAction.UPDATE_CONSTRAINTS,
                PhotoBackupPrefs.PeriodicSyncAction.KEEP_EXISTING -> {
                    val wm = WorkManager.getInstance(ctx)
                    if (plan.action == PhotoBackupPrefs.PeriodicSyncAction.REPLACE_LEGACY ||
                        plan.action == PhotoBackupPrefs.PeriodicSyncAction.REPLACE_GENERATION
                    ) {
                        ActiveBackupRegistry.cancelAllExcept(snap.generation)
                    }

                    val constraints = Constraints.Builder()
                        .setRequiredNetworkType(
                            if (plan.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED
                        )
                        .setRequiresCharging(plan.chargingOnly)
                        .build()

                    val input = Data.Builder()
                        .putLong(KEY_INPUT_GENERATION, snap.generation)
                        .putString(KEY_INPUT_BINDING, snap.binding)
                        .putBoolean(KEY_INPUT_REQUIRE_ENABLED, true)
                        .build()

                    val req = PeriodicWorkRequestBuilder<PhotoBackupWorker>(1, TimeUnit.HOURS)
                        .setConstraints(constraints)
                        .setInputData(input)
                        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.MINUTES)
                        .build()

                    val policy = when (plan.action) {
                        PhotoBackupPrefs.PeriodicSyncAction.REPLACE_LEGACY,
                        PhotoBackupPrefs.PeriodicSyncAction.REPLACE_GENERATION ->
                            ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE
                        PhotoBackupPrefs.PeriodicSyncAction.UPDATE_CONSTRAINTS ->
                            ExistingPeriodicWorkPolicy.UPDATE
                        PhotoBackupPrefs.PeriodicSyncAction.KEEP_EXISTING ->
                            ExistingPeriodicWorkPolicy.KEEP
                        else -> ExistingPeriodicWorkPolicy.KEEP
                    }

                    wm.enqueueUniquePeriodicWork(PERIODIC_WORK_NAME, policy, req)
                    PhotoBackupPrefs.recordScheduledPeriodicState(
                        ctx = ctx,
                        generation = snap.generation,
                        binding = snap.binding,
                        wifiOnly = plan.wifiOnly,
                        chargingOnly = plan.chargingOnly
                    )
                }
            }
        }

        private fun hasOutstandingUniqueWork(wm: WorkManager, uniqueName: String): Boolean {
            return try {
                val infos = wm.getWorkInfosForUniqueWork(uniqueName).get(5, TimeUnit.SECONDS)
                infos.any { !it.state.isFinished }
            } catch (_: Exception) {
                false
            }
        }

        /**
         * Upgrade-safe WorkManager migration after namespace/package relocation.
         * Inspects outstanding one-time backup and generation-scoped revocation-retry work BEFORE
         * cancelling legacy worker entries, then re-enqueues active periodic, one-time, and
         * revocation-retry work under org.orangehub.app.PhotoBackupWorker without wiping app data,
         * upload history, or credentials.
         */
        fun migrateWorkAfterUpgrade(ctx: Context) {
            val wm = WorkManager.getInstance(ctx)

            // 1. Inspect & preserve any generation-scoped revocation retry (runs even when Immich is disabled).
            val hadRevocationRetry = hasOutstandingUniqueWork(wm, REVOCATION_RETRY_WORK_NAME)
            val pendingRevocation = PhotoBackupPrefs.getPendingRevocationRetryDescriptor(ctx)
            wm.cancelUniqueWork(REVOCATION_RETRY_WORK_NAME)
            if (pendingRevocation != null && (hadRevocationRetry || PhotoBackupPrefs.isFailClosedBlocked(ctx))) {
                scheduleRevocationRetry(
                    ctx = ctx,
                    expectedGeneration = pendingRevocation.generation,
                    expectedBinding = pendingRevocation.binding,
                    lastStatus = pendingRevocation.lastStatus,
                    lastError = pendingRevocation.lastError
                )
            }

            if (!BuildConfig.IMMICH_ENABLED || PhotoBackupPrefs.DEFAULT_PHOTOS_HOST.isBlank()) {
                cancelAllWork(ctx)
                return
            }

            // 2. Inspect & preserve any outstanding one-time photo backup work under the new Worker class.
            val hadOneTimeBackup = hasOutstandingUniqueWork(wm, ONETIME_WORK_NAME)
            wm.cancelUniqueWork(ONETIME_WORK_NAME)
            if (hadOneTimeBackup) {
                triggerNow(ctx)
            }

            // 3. Bump-driven REPLACE_LEGACY inside syncSchedule cancels & re-enqueues periodic work.
            syncSchedule(ctx)
        }

        fun triggerNow(ctx: Context): Boolean {
            if (!BuildConfig.IMMICH_ENABLED || PhotoBackupPrefs.DEFAULT_PHOTOS_HOST.isBlank()) {
                cancelAllWork(ctx)
                return false
            }
            if (!isSecureChannelSupported()) {
                failClosedWithoutSecureChannel(ctx)
                return false
            }
            if (PhotoBackupPrefs.isFailClosedBlocked(ctx)) {
                cancelAllWork(ctx)
                return false
            }
            val snap = PhotoBackupPrefs.getAccountSnapshot(ctx)
            if (!snap.isComplete) {
                cancelAllWork(ctx)
                return false
            }
            if (ActiveBackupRegistry.hasActiveGeneration(snap.generation, snap.binding)) {
                return true
            }
            ActiveBackupRegistry.cancelAllExcept(snap.generation)
            PhotoBackupPrefs.clearLastError(ctx)
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val input = Data.Builder()
                .putLong(KEY_INPUT_GENERATION, snap.generation)
                .putString(KEY_INPUT_BINDING, snap.binding)
                .putBoolean(KEY_INPUT_REQUIRE_ENABLED, false)
                .build()
            val req = OneTimeWorkRequestBuilder<PhotoBackupWorker>()
                .setConstraints(constraints)
                .setInputData(input)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()
            // REPLACE cancels any legacy unbound or stale one-time work rather than keeping it
            WorkManager.getInstance(ctx).enqueueUniqueWork(
                ONETIME_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                req
            )
            return true
        }

        fun listBuckets(ctx: Context): JSONArray {
            val counts = LinkedHashMap<String, Int>()
            if (!hasMediaPermission(ctx)) return JSONArray()

            val uris = listOf(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            )
            val projection = arrayOf(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME)
            for (contentUri in uris) {
                try {
                    ctx.contentResolver.query(contentUri, projection, null, null, null)?.use { c ->
                        val col = c.getColumnIndex(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME)
                        if (col >= 0) {
                            while (c.moveToNext()) {
                                val name = c.getString(col)
                                if (!name.isNullOrBlank()) {
                                    counts[name] = (counts[name] ?: 0) + 1
                                }
                            }
                        }
                    }
                } catch (_: Exception) {
                }
            }

            val sorted = counts.entries.sortedWith(
                compareByDescending<Map.Entry<String, Int>> { it.key.equals("Camera", ignoreCase = true) }
                    .thenByDescending { it.value }
            )
            val arr = JSONArray()
            for ((name, count) in sorted) {
                arr.put(JSONObject().apply {
                    put("name", name)
                    put("count", count)
                })
            }
            return arr
        }
    }

    private data class MediaCandidate(
        val id: String,
        val uri: Uri,
        val name: String,
        val mime: String,
        val size: Long,
        val createdMs: Long,
        val modifiedMs: Long,
        val cacheKey: String
    )

    private data class MediaItem(
        val id: String,
        val uri: Uri,
        val name: String,
        val mime: String,
        val size: Long,
        val createdMs: Long,
        val modifiedMs: Long,
        val cacheKey: String,
        val sha1Hex: String
    )

    private fun tryPromoteForeground(ctx: Context, statusText: String) {
        try {
            NotificationHelper.ensureChannels(ctx)
            val notification = NotificationCompat.Builder(ctx, NotificationHelper.CHANNEL_SERVICE)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Orange Hub 相册备份")
                .setContentText(statusText)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setOngoing(true)
                .setSilent(true)
                .build()
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ForegroundInfo(41002, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                ForegroundInfo(41002, notification)
            }
            setForegroundAsync(info)
        } catch (_: Exception) {
            // Android 14+ may block FGS start when triggered purely in background; keep running as regular Worker
        }
    }

    override fun onStopped() {
        super.onStopped()
        activeHandle?.cancel()
    }

    private fun notifyStatus() {
        val intent = Intent(ACTION_STATUS_CHANGED).setPackage(applicationContext.packageName)
        applicationContext.sendBroadcast(intent)
    }

    private fun isSessionStillActive(
        ctx: Context,
        expectedGen: Long,
        expectedBinding: String,
        expectedApiKey: String,
        requireEnabled: Boolean,
        handle: BackupCancellationHandle?,
        forceFullCheck: Boolean = false
    ): Boolean {
        if (isStopped) {
            handle?.cancel()
            return false
        }
        if (handle != null && handle.isCancelled) return false

        // Inside tight MediaStore / SHA-1 / 16KB-chunk loops, rely on instant 1ns atomic cancellation flags
        // and re-verify disk auth store & WebViewFeature at most once every 500ms (or immediately on boundaries).
        val nowNs = System.nanoTime()
        if (!forceFullCheck && lastFullActiveCheckNs > 0L && (nowNs - lastFullActiveCheckNs) < 500_000_000L) {
            return true
        }

        if (!isSecureChannelSupported()) {
            handle?.cancel()
            failClosedWithoutSecureChannel(ctx)
            return false
        }
        val active = PhotoBackupPrefs.isGenerationActive(
            ctx = ctx,
            expectedGeneration = expectedGen,
            expectedBinding = expectedBinding,
            requireEnabled = requireEnabled,
            expectedApiKey = expectedApiKey
        )
        if (!active) {
            handle?.cancel()
        } else {
            lastFullActiveCheckNs = nowNs
        }
        return active
    }

    private fun ensureSessionActive(
        ctx: Context,
        expectedGen: Long,
        expectedBinding: String,
        expectedApiKey: String,
        requireEnabled: Boolean,
        handle: BackupCancellationHandle,
        forceFullCheck: Boolean = false
    ) {
        if (!isSessionStillActive(ctx, expectedGen, expectedBinding, expectedApiKey, requireEnabled, handle, forceFullCheck)) {
            throw BackupGenerationAbortedException()
        }
    }

    override fun doWork(): Result {
        val ctx = applicationContext
        // R2-B3 fail-closed: if the secure WebMessage channel is unavailable, invalidate saved credentials,
        // disconnect active transfers, cancel both work names, and refuse to run with saved credentials.
        if (!isSecureChannelSupported()) {
            failClosedWithoutSecureChannel(ctx)
            return Result.success()
        }
        // Strict M3 binding check: legacy work items missing generation or binding inputs
        // must NEVER adopt current preferences; exit cleanly and let syncSchedule/triggerNow re-enqueue.
        val expectedGen = inputData.getLong(KEY_INPUT_GENERATION, -1L)
        val expectedBinding = (inputData.getString(KEY_INPUT_BINDING) ?: "").trim().lowercase(Locale.ROOT)
        val requireEnabled = inputData.getBoolean(KEY_INPUT_REQUIRE_ENABLED, true)

        if (expectedGen <= 0L || expectedBinding.isBlank()) {
            return Result.success()
        }

        // Generation-scoped durable revocation retry mode (R1-M2):
        // Strictly revocation-only; NEVER scans media, NEVER connects to Immich, NEVER uploads,
        // and NEVER revokes or clears a newer account's credentials.
        if (inputData.getBoolean(KEY_INPUT_REVOCATION_ONLY, false)) {
            val revStatus = inputData.getString(KEY_INPUT_REVOCATION_STATUS) ?: AUTH_EXPIRED_STATUS
            val revError = inputData.getString(KEY_INPUT_REVOCATION_ERROR) ?: ""
            val outcome = PhotoBackupPrefs.retryDurableRevocationForGeneration(
                ctx = ctx,
                expectedGeneration = expectedGen,
                expectedBinding = expectedBinding,
                lastStatus = revStatus,
                lastError = revError
            )
            return when (outcome) {
                PhotoBackupPrefs.RevocationRetryOutcome.REVOKED_PERSISTED -> {
                    cancelAllWork(ctx)
                    notifyStatus()
                    Result.success()
                }
                PhotoBackupPrefs.RevocationRetryOutcome.RETRY_NEEDED -> {
                    cancelAllWork(ctx)
                    notifyStatus()
                    Result.retry()
                }
                PhotoBackupPrefs.RevocationRetryOutcome.ALREADY_REVOKED,
                PhotoBackupPrefs.RevocationRetryOutcome.SUPERSEDED_NO_OP -> Result.success()
            }
        }

        val snapshot = PhotoBackupPrefs.getAccountSnapshot(ctx)
        if (!snapshot.isComplete ||
            snapshot.generation != expectedGen ||
            !snapshot.binding.equals(expectedBinding, ignoreCase = true) ||
            (requireEnabled && !snapshot.enabled)
        ) {
            return Result.success()
        }
        val apiKey = snapshot.apiKey

        val handle = ActiveBackupRegistry.register(expectedGen, expectedBinding)
        activeHandle = handle

        var processed = 0
        var totalCandidates = 0
        var uploaded = 0
        var skippedDup = 0
        var skippedDeleted = 0
        var deletedGateDegraded = false
        var failed = 0
        var lastErr = ""

        return try {
            if (isStopped) {
                handle.cancel()
                return Result.success()
            }
            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)

            val serverUrl = try {
                validateTrustedPhotosServerUrl(PhotoBackupPrefs.getServerUrl(ctx))
            } catch (_: SecurityException) {
                if (PhotoBackupPrefs.updateProgress(
                        ctx,
                        isRunning = false,
                        lastError = "云相册服务地址校验失败",
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding
                    )
                ) {
                    notifyStatus()
                }
                return Result.failure()
            }

            if (!hasMediaPermission(ctx)) {
                if (PhotoBackupPrefs.updateProgress(
                        ctx,
                        isRunning = false,
                        lastError = "缺少相册读取权限，请先授权",
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding
                    )
                ) {
                    notifyStatus()
                }
                return Result.failure()
            }

            // Authoritative server-side credential & account validation BEFORE scanning or uploading photos:
            //  - HTTP 200 matching user -> proceed
            //  - HTTP 401/403 or mismatched account -> durably disable/clear credentials, cancel work, stop cleanly
            //  - Transient network/5xx error -> preserve credentials & config, retry cleanly
            val usersMeUrlStr = "$serverUrl/api/users/me"
            validateTrustedPhotosServerUrl(usersMeUrlStr)
            val preflightDelays = longArrayOf(2_000L, 5_000L)
            var preflightAttempt = 0
            var preflight: PreflightDecision
            while (true) {
                preflight = preflightValidateAndEnforceServerAuth(
                    usersMeUrl = URL(usersMeUrlStr),
                    apiKey = apiKey,
                    expectedBinding = expectedBinding,
                    handle = handle,
                    isStillActive = {
                        isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                    },
                    revokeMatchingGeneration = { statusText, errorText ->
                        PhotoBackupPrefs.clearCredentialsAndDisableIfGenerationMatches(
                            ctx = ctx,
                            expectedGeneration = expectedGen,
                            expectedBinding = expectedBinding,
                            lastStatus = statusText,
                            lastError = errorText
                        )
                    },
                    cancelAllScheduledWork = { cancelAllWork(ctx) },
                    scheduleRevocationRetry = { statusText, errorText ->
                        scheduleRevocationRetry(ctx, expectedGen, expectedBinding, statusText, errorText)
                    },
                    notifyStatusChanged = { notifyStatus() }
                )
                if (preflight.action != PreflightAction.TRANSIENT_RETRY || preflightAttempt >= preflightDelays.size) {
                    break
                }
                val delayMs = preflightDelays[preflightAttempt]
                preflightAttempt++
                val delaySec = maxOf(1L, (delayMs + 999L) / 1000L)
                PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = true,
                    current = 0,
                    total = 0,
                    lastStatus = "网络暂时不稳定，${delaySec} 秒后自动重连（第 $preflightAttempt/${preflightDelays.size} 次）…",
                    lastError = "",
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
                notifyStatus()
                interruptibleSleep(delayMs) {
                    isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                }
            }
            when (preflight.action) {
                PreflightAction.AUTH_REVOKED_STOP -> return Result.success()
                PreflightAction.AUTH_REVOCATION_FAILED -> return Result.failure(
                    Data.Builder()
                        .putString("error", "revocation_persistence_failed")
                        .putString("detail", preflight.detail)
                        .build()
                )
                PreflightAction.TRANSIENT_RETRY -> {
                    val friendly = classifyBackupErrorDetail(preflight.detail)
                    if (PhotoBackupPrefs.updateProgress(
                            ctx,
                            isRunning = false,
                            lastStatus = friendly.statusText,
                            lastError = friendly.formatLastError(),
                            expectedGeneration = expectedGen,
                            expectedBinding = expectedBinding
                        )
                    ) {
                        notifyStatus()
                    }
                    return Result.retry()
                }
                PreflightAction.PROCEED -> Unit
            }

            val selectedBuckets = PhotoBackupPrefs.getSelectedBuckets(ctx)
            if (!PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = true,
                    current = 0,
                    total = 0,
                    lastStatus = "正在扫描相册目录…",
                    lastError = "",
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
            ) {
                return Result.success()
            }
            notifyStatus()
            tryPromoteForeground(ctx, "正在增量备份相册…")

            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle, forceFullCheck = true)
            val candidates = scanMediaMetadata(ctx, selectedBuckets, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle, forceFullCheck = true)

            totalCandidates = candidates.size
            if (candidates.isEmpty()) {
                if (PhotoBackupPrefs.updateProgress(
                        ctx,
                        isRunning = false,
                        current = 0,
                        total = 0,
                        lastStatus = "所选相册暂无可备份的照片或视频",
                        lastError = "",
                        markSyncCompleted = true,
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding
                    )
                ) {
                    notifyStatus()
                }
                return Result.success()
            }

            if (!PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = true,
                    current = 0,
                    total = totalCandidates,
                    lastStatus = "已发现 $totalCandidates 项，开始分批增量备份…",
                    lastError = "",
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
            ) {
                return Result.success()
            }
            notifyStatus()

            // 删除防回传：本次运行先取一次本人黑名单修订号，据此判断本地跳过标记是否仍可信（恢复/清除后会变化）。
            val revProbe = queryDeletedChecksums(
                ctx = ctx,
                apiKey = apiKey,
                checksums = emptyList(),
                expectedGen = expectedGen,
                expectedBinding = expectedBinding,
                requireEnabled = requireEnabled,
                handle = handle
            )
            if (revProbe == null) deletedGateDegraded = true
            var currentTombstoneRev: Long? = revProbe?.tombstoneRev

            // Streaming pipeline (newest first): small first batch (20) for instant upload feedback, then 40 per batch
            var batchStart = 0
            while (batchStart < totalCandidates) {
                ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle, forceFullCheck = true)
                val curBatchSize = if (batchStart == 0) 20 else 40
                val slice = candidates.subList(batchStart, minOf(batchStart + curBatchSize, totalCandidates))
                batchStart += curBatchSize

                val toCheck = mutableListOf<MediaItem>()
                val newSha1s = HashMap<String, String>()
                var skippedInBatch = 0

                for (cand in slice) {
                    ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                    if (PhotoBackupPrefs.isUploadedAsset(ctx, expectedBinding, cand.cacheKey)) {
                        skippedDup++
                        processed++
                        skippedInBatch++
                        continue
                    }
                    if (DeletedChecksumGate.shouldSkip(
                            PhotoBackupPrefs.getDeletedSkipMarker(ctx, expectedBinding, cand.cacheKey),
                            currentTombstoneRev,
                            System.currentTimeMillis()
                        )
                    ) {
                        skippedDeleted++
                        processed++
                        skippedInBatch++
                        continue
                    }

                    var sha1 = PhotoBackupPrefs.getCachedSha1(ctx, cand.cacheKey)
                    if (sha1 == null) {
                        if (toCheck.size % 8 == 0) {
                            PhotoBackupPrefs.updateProgress(
                                ctx,
                                isRunning = true,
                                current = processed,
                                total = totalCandidates,
                                currentFile = cand.name,
                                lastStatus = "正在校验 (${processed + 1}/$totalCandidates)：${cand.name}",
                                expectedGeneration = expectedGen,
                                expectedBinding = expectedBinding
                            )
                            notifyStatus()
                        }
                        sha1 = computeSha1(ctx, cand.uri) {
                            isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                        }
                        if (sha1 != null) {
                            newSha1s[cand.cacheKey] = sha1
                        }
                    }

                    if (sha1 == null) {
                        processed++
                        continue
                    }
                    toCheck.add(
                        MediaItem(
                            id = cand.id,
                            uri = cand.uri,
                            name = cand.name,
                            mime = cand.mime,
                            size = cand.size,
                            createdMs = cand.createdMs,
                            modifiedMs = cand.modifiedMs,
                            cacheKey = cand.cacheKey,
                            sha1Hex = sha1
                        )
                    )
                }

                if (newSha1s.isNotEmpty()) {
                    PhotoBackupPrefs.putCachedSha1Batch(ctx, newSha1s)
                }

                if (toCheck.isEmpty()) {
                    if (skippedInBatch > 0) {
                        PhotoBackupPrefs.updateProgress(
                            ctx,
                            isRunning = true,
                            current = processed,
                            total = totalCandidates,
                            lastStatus = "已跳过云端已有内容 ($processed/$totalCandidates)…",
                            expectedGeneration = expectedGen,
                            expectedBinding = expectedBinding
                        )
                        notifyStatus()
                    }
                    continue
                }

                PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = true,
                    current = processed,
                    total = totalCandidates,
                    lastStatus = "正在比对去重 ($processed/$totalCandidates)…",
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
                notifyStatus()

                // 删除防回传：先查本人在 Orange Hub 删除过的指纹，命中直接跳过并本地标记；
                // 查询失败时本批不跳过任何照片（新图照常备份），原因记录日志并在结果中提示。
                val deletedLookup = queryDeletedChecksums(
                    ctx = ctx,
                    apiKey = apiKey,
                    checksums = toCheck.map { it.sha1Hex },
                    expectedGen = expectedGen,
                    expectedBinding = expectedBinding,
                    requireEnabled = requireEnabled,
                    handle = handle
                )
                ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                var toDedup: List<MediaItem> = toCheck
                if (deletedLookup == null) {
                    deletedGateDegraded = true
                } else {
                    deletedLookup.tombstoneRev?.let { currentTombstoneRev = it }
                    if (deletedLookup.hits.isNotEmpty()) {
                        val (blocked, rest) = DeletedChecksumGate.partition(toCheck, deletedLookup.hits) { it.sha1Hex }
                        val rev = deletedLookup.tombstoneRev
                        if (rev != null) {
                            PhotoBackupPrefs.putDeletedSkipMarkers(
                                ctx,
                                expectedBinding,
                                blocked.map { it.cacheKey },
                                DeletedChecksumGate.encodeSkipMarker(rev, System.currentTimeMillis())
                            )
                        }
                        skippedDeleted += blocked.size
                        processed += blocked.size
                        toDedup = rest
                    }
                }
                if (toDedup.isEmpty()) continue

                val toUpload = filterMissingAssets(
                    ctx = ctx,
                    serverUrl = serverUrl,
                    apiKey = apiKey,
                    items = toDedup,
                    expectedGen = expectedGen,
                    expectedBinding = expectedBinding,
                    requireEnabled = requireEnabled,
                    handle = handle,
                    onRetryWait = { attempt, maxAttempts, delayMs, _ ->
                        val delaySec = maxOf(1L, (delayMs + 999L) / 1000L)
                        PhotoBackupPrefs.updateProgress(
                            ctx,
                            isRunning = true,
                            current = processed,
                            total = totalCandidates,
                            lastStatus = "网络波动，${delaySec} 秒后自动重试去重（第 $attempt/$maxAttempts 次）…",
                            lastError = "",
                            expectedGeneration = expectedGen,
                            expectedBinding = expectedBinding
                        )
                        notifyStatus()
                    }
                )
                ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)

                val toUploadIds = toUpload.map { it.id }.toHashSet()
                val alreadyOnServerKeys = mutableListOf<String>()
                for (item in toDedup) {
                    if (!toUploadIds.contains(item.id)) {
                        alreadyOnServerKeys.add(item.cacheKey)
                        skippedDup++
                        processed++
                    }
                }
                if (alreadyOnServerKeys.isNotEmpty()) {
                    PhotoBackupPrefs.markUploadedAssetsBatch(ctx, expectedBinding, alreadyOnServerKeys)
                    PhotoBackupPrefs.updateProgress(
                        ctx,
                        isRunning = true,
                        current = processed,
                        total = totalCandidates,
                        lastStatus = "云端去重完成 ($processed/$totalCandidates)…",
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding
                    )
                    notifyStatus()
                }

                val uploadedInBatchKeys = mutableListOf<String>()
                for (item in toUpload) {
                    ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)

                    if (!PhotoBackupPrefs.updateProgress(
                            ctx,
                            isRunning = true,
                            current = processed,
                            total = totalCandidates,
                            currentFile = item.name,
                            lastStatus = "正在上传 (${processed + 1}/$totalCandidates)：${item.name}",
                            expectedGeneration = expectedGen,
                            expectedBinding = expectedBinding
                        )
                    ) {
                        throw BackupGenerationAbortedException()
                    }
                    notifyStatus()

                    try {
                        ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                        val outcome = uploadAsset(
                            ctx = ctx,
                            serverUrl = serverUrl,
                            apiKey = apiKey,
                            item = item,
                            expectedGen = expectedGen,
                            expectedBinding = expectedBinding,
                            requireEnabled = requireEnabled,
                            handle = handle,
                            onRetryWait = { attempt, maxAttempts, delayMs, _ ->
                                val delaySec = maxOf(1L, (delayMs + 999L) / 1000L)
                                PhotoBackupPrefs.updateProgress(
                                    ctx,
                                    isRunning = true,
                                    current = processed,
                                    total = totalCandidates,
                                    currentFile = item.name,
                                    lastStatus = "网络波动，${delaySec} 秒后重试上传（第 $attempt/$maxAttempts 次）：${item.name}",
                                    lastError = "",
                                    expectedGeneration = expectedGen,
                                    expectedBinding = expectedBinding
                                )
                                notifyStatus()
                            }
                        )
                        ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                        if (outcome == "duplicate") {
                            skippedDup++
                        } else {
                            uploaded++
                        }
                        uploadedInBatchKeys.add(item.cacheKey)
                        processed++
                        if (!PhotoBackupPrefs.updateProgress(
                                ctx,
                                isRunning = true,
                                current = processed,
                                total = totalCandidates,
                                currentFile = item.name,
                                lastStatus = "已处理 $processed/$totalCandidates（新增 $uploaded）",
                                backedUpDelta = if (outcome == "created") 1 else 0,
                                expectedGeneration = expectedGen,
                                expectedBinding = expectedBinding
                            )
                        ) {
                            throw BackupGenerationAbortedException()
                        }
                        notifyStatus()
                    } catch (e: BackupGenerationAbortedException) {
                        if (uploadedInBatchKeys.isNotEmpty()) {
                            PhotoBackupPrefs.markUploadedAssetsBatch(ctx, expectedBinding, uploadedInBatchKeys)
                        }
                        throw e
                    } catch (e: ImmichAuthRejectedException) {
                        throw e
                    } catch (e: SecurityException) {
                        if (uploadedInBatchKeys.isNotEmpty()) {
                            PhotoBackupPrefs.markUploadedAssetsBatch(ctx, expectedBinding, uploadedInBatchKeys)
                        }
                        throw e
                    } catch (e: Exception) {
                        if (!isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)) {
                            if (uploadedInBatchKeys.isNotEmpty()) {
                                PhotoBackupPrefs.markUploadedAssetsBatch(ctx, expectedBinding, uploadedInBatchKeys)
                            }
                            throw BackupGenerationAbortedException()
                        }
                        if (isTransientNetworkFailure(e)) {
                            // Sustained network outage after per-file retries: flush uploaded progress
                            // and pause cleanly so WorkManager resumes when network recovers.
                            if (uploadedInBatchKeys.isNotEmpty()) {
                                PhotoBackupPrefs.markUploadedAssetsBatch(ctx, expectedBinding, uploadedInBatchKeys)
                            }
                            throw e
                        }
                        failed++
                        processed++
                        lastErr = "${item.name}: ${e.message ?: "上传失败"}"
                    }
                }

                if (uploadedInBatchKeys.isNotEmpty()) {
                    PhotoBackupPrefs.markUploadedAssetsBatch(ctx, expectedBinding, uploadedInBatchKeys)
                }
            }

            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)

            val summary = buildString {
                if (uploaded == 0 && failed == 0 && skippedDeleted == 0) {
                    append("全部已同步（共 $totalCandidates 项均在云端）")
                } else {
                    append("本次完成：新上传 $uploaded 项")
                    if (skippedDup > 0) append("，跳过重复 $skippedDup 项")
                    if (skippedDeleted > 0) append("，跳过已在云端删除 $skippedDeleted 项")
                    if (failed > 0) append("，失败 $failed 项")
                }
                if (deletedGateDegraded) append("（删除记录暂不可查，已按常规备份）")
            }

            if (PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = false,
                    current = totalCandidates,
                    total = totalCandidates,
                    currentFile = "",
                    lastStatus = summary,
                    lastError = lastErr,
                    markSyncCompleted = true,
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
            ) {
                notifyStatus()
            }
            if (failed > 0 && uploaded == 0) Result.retry() else Result.success()
        } catch (_: BackupGenerationAbortedException) {
            // If WorkManager stopped us (e.g. OS timeout/constraints) while the account generation is STILL valid,
            // cleanly release isRunning=false so the UI never stays stuck at 0% and let WorkManager resume later.
            if (isStopped && PhotoBackupPrefs.isGenerationActive(
                    ctx = ctx,
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding,
                    requireEnabled = requireEnabled,
                    expectedApiKey = apiKey
                )
            ) {
                PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = false,
                    current = processed,
                    total = totalCandidates,
                    lastStatus = "备份已暂停，稍后将自动续传",
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
                notifyStatus()
                Result.retry()
            } else {
                // Account switched, logged out, or disabled while in-flight: abort cleanly without touching newer state.
                Result.success()
            }
        } catch (e: ImmichAuthRejectedException) {
            // Authoritative 401/403 during dedup or upload: stop transfers immediately, durably revoke/disable
            // backup, and surface failure + schedule generation-scoped revocation retry if persistence fails (R1-M2).
            val decision = enforceAuthoritativeAuthRejection(
                statusMessage = e.statusMessage,
                userMessage = e.userMessage,
                reasonCode = e.reasonCode,
                handle = handle,
                revokeMatchingGeneration = { statusText, errorText ->
                    PhotoBackupPrefs.clearCredentialsAndDisableIfGenerationMatches(
                        ctx = ctx,
                        expectedGeneration = expectedGen,
                        expectedBinding = expectedBinding,
                        lastStatus = statusText,
                        lastError = errorText
                    )
                },
                cancelAllScheduledWork = { cancelAllWork(ctx) },
                scheduleRevocationRetry = { statusText, errorText ->
                    scheduleRevocationRetry(ctx, expectedGen, expectedBinding, statusText, errorText)
                },
                notifyStatusChanged = { notifyStatus() }
            )
            if (decision.action == PreflightAction.AUTH_REVOCATION_FAILED) {
                Result.failure(
                    Data.Builder()
                        .putString("error", "revocation_persistence_failed")
                        .putString("detail", decision.detail)
                        .build()
                )
            } else {
                Result.success()
            }
        } catch (e: SecurityException) {
            if (PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = false,
                    lastStatus = "备份已中止",
                    lastError = e.message ?: "安全校验失败",
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
            ) {
                notifyStatus()
            }
            Result.failure()
        } catch (e: Exception) {
            if (!isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)) {
                return Result.success()
            }
            val friendly = classifyBackupError(e)
            if (PhotoBackupPrefs.updateProgress(
                    ctx,
                    isRunning = false,
                    current = processed,
                    total = totalCandidates,
                    lastStatus = friendly.statusText,
                    lastError = friendly.formatLastError(),
                    expectedGeneration = expectedGen,
                    expectedBinding = expectedBinding
                )
            ) {
                notifyStatus()
            }
            Result.retry()
        } finally {
            activeHandle = null
            ActiveBackupRegistry.unregister(handle)
        }
    }

    private fun scanMediaMetadata(
        ctx: Context,
        selectedBuckets: Set<String>,
        expectedGen: Long,
        expectedBinding: String,
        apiKey: String,
        requireEnabled: Boolean,
        handle: BackupCancellationHandle
    ): List<MediaCandidate> {
        val out = mutableListOf<MediaCandidate>()
        val bucketLower = selectedBuckets.map { it.lowercase(Locale.ROOT) }.toSet()

        val sources = listOf(
            Pair("img", MediaStore.Images.Media.EXTERNAL_CONTENT_URI),
            Pair("vid", MediaStore.Video.Media.EXTERNAL_CONTENT_URI)
        )

        val projection = mutableListOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.DATE_MODIFIED,
            MediaStore.MediaColumns.BUCKET_DISPLAY_NAME
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection.add(MediaStore.MediaColumns.DATE_TAKEN)
            projection.add(MediaStore.MediaColumns.IS_PENDING)
        }

        val sortOrder = "${MediaStore.MediaColumns.DATE_MODIFIED} DESC"

        for ((prefix, contentUri) in sources) {
            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
            try {
                ctx.contentResolver.query(contentUri, projection.toTypedArray(), null, null, sortOrder)?.use { c ->
                    val idCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
                    val nameCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                    val mimeCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)
                    val sizeCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                    val addedCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
                    val modCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_MODIFIED)
                    val bucketCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME)
                    val takenCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) c.getColumnIndex(MediaStore.MediaColumns.DATE_TAKEN) else -1
                    val pendingCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) c.getColumnIndex(MediaStore.MediaColumns.IS_PENDING) else -1

                    while (c.moveToNext()) {
                        ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                        if (pendingCol >= 0 && c.getInt(pendingCol) != 0) continue
                        val bucket = c.getString(bucketCol) ?: ""
                        if (bucketLower.isNotEmpty() && !bucketLower.contains(bucket.lowercase(Locale.ROOT))) continue

                        val rowId = c.getLong(idCol)
                        val size = c.getLong(sizeCol)
                        if (size <= 0L) continue

                        val name = c.getString(nameCol) ?: "${prefix}_$rowId"
                        val mime = c.getString(mimeCol) ?: if (prefix == "vid") "video/mp4" else "image/jpeg"
                        val modifiedSec = c.getLong(modCol)
                        val addedSec = c.getLong(addedCol)
                        val takenMs = if (takenCol >= 0) c.getLong(takenCol) else 0L
                        val createdMs = when {
                            takenMs > 0L -> takenMs
                            modifiedSec > 0L -> modifiedSec * 1000L
                            addedSec > 0L -> addedSec * 1000L
                            else -> System.currentTimeMillis()
                        }
                        val modifiedMs = if (modifiedSec > 0L) modifiedSec * 1000L else createdMs
                        val itemUri = ContentUris.withAppendedId(contentUri, rowId)
                        val cacheKey = "${prefix}_${rowId}_${size}_${modifiedSec}"

                        out.add(
                            MediaCandidate(
                                id = "${prefix}_$rowId",
                                uri = itemUri,
                                name = name,
                                mime = mime,
                                size = size,
                                createdMs = createdMs,
                                modifiedMs = modifiedMs,
                                cacheKey = cacheKey
                            )
                        )
                    }
                }
            } catch (e: BackupGenerationAbortedException) {
                throw e
            } catch (_: Exception) {
            }
        }
        out.sortByDescending { it.modifiedMs }
        return out
    }

    private fun computeSha1(ctx: Context, uri: Uri, isStillActive: () -> Boolean): String? {
        return try {
            val md = MessageDigest.getInstance("SHA-1")
            val buf = ByteArray(65536)
            ctx.contentResolver.openInputStream(uri)?.use { input ->
                while (true) {
                    if (!isStillActive()) throw BackupGenerationAbortedException()
                    val read = input.read(buf)
                    if (read <= 0) break
                    md.update(buf, 0, read)
                }
            } ?: return null
            md.digest().joinToString("") { "%02x".format(it) }
        } catch (e: BackupGenerationAbortedException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    private data class DeletedLookup(val hits: Set<String>, val tombstoneRev: Long?)

    /**
     * 返回命中本人删除黑名单的指纹（小写 hex）及服务端修订号；checksums 为空时只取修订号。
     * 服务端不可达、鉴权失败或响应异常时返回 null 并告警，调用方本批不跳过任何照片；取消与账号切换照常中止。
     */
    private fun queryDeletedChecksums(
        ctx: Context,
        apiKey: String,
        checksums: List<String>,
        expectedGen: Long,
        expectedBinding: String,
        requireEnabled: Boolean,
        handle: BackupCancellationHandle
    ): DeletedLookup? {
        val target = try {
            validateTrustedHubUrl("${OriginGuard.BASE_URL}${DeletedChecksumGate.CHECK_PATH}")
        } catch (e: SecurityException) {
            Log.w(TAG, "删除记录查询地址校验失败，本次按常规备份：${e.message}")
            return null
        }
        val hits = HashSet<String>()
        var rev: Long? = null
        val batches = DeletedChecksumGate.batches(checksums).ifEmpty { listOf(emptyList<String>()) }
        for (batch in batches) {
            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
            val result = try {
                val r = BackupHttpExecutor.executeJsonPost(
                    targetUrl = URL(target),
                    apiKey = apiKey,
                    payloadBytes = DeletedChecksumGate.buildPayload(batch),
                    handle = handle,
                    isStillActive = {
                        isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                    },
                    connectTimeoutMs = 10000,
                    readTimeoutMs = 15000
                )
                DeletedChecksumGate.interpret(r.statusCode, r.bodyText, batch)
            } catch (e: BackupGenerationAbortedException) {
                throw e
            } catch (e: Exception) {
                DeletedChecksumGate.BatchResult.Degraded("网络异常 ${e.javaClass.simpleName}")
            }
            when (result) {
                is DeletedChecksumGate.BatchResult.Ok -> {
                    hits.addAll(result.deleted)
                    if (result.tombstoneRev != null) rev = result.tombstoneRev
                }
                is DeletedChecksumGate.BatchResult.Degraded -> {
                    Log.w(TAG, "删除记录查询失败（${result.reason}），本批不跳过任何照片，按常规去重备份")
                    return null
                }
            }
        }
        return DeletedLookup(hits, rev)
    }

    private fun filterMissingAssets(
        ctx: Context,
        serverUrl: String,
        apiKey: String,
        items: List<MediaItem>,
        expectedGen: Long,
        expectedBinding: String,
        requireEnabled: Boolean,
        handle: BackupCancellationHandle,
        onRetryWait: (attempt: Int, maxAttempts: Int, delayMs: Long, error: Throwable) -> Unit = { _, _, _, _ -> }
    ): List<MediaItem> {
        val trustedBase = validateTrustedPhotosServerUrl(serverUrl)
        val acceptedIds = HashSet<String>()
        val batchSize = 80
        var i = 0
        while (i < items.size) {
            ensureSessionActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
            val slice = items.subList(i, minOf(i + batchSize, items.size))
            val assetsArr = JSONArray()
            for (item in slice) {
                assetsArr.put(JSONObject().apply {
                    put("id", item.id)
                    put("checksum", item.sha1Hex)
                })
            }
            val payload = JSONObject().put("assets", assetsArr).toString().toByteArray(Charsets.UTF_8)

            val targetUrl = "$trustedBase/api/assets/bulk-upload-check"
            validateTrustedPhotosServerUrl(targetUrl)
            val resp = executeWithTransientRetry(
                retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
                isStillActive = {
                    isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                },
                onRetryWait = onRetryWait
            ) {
                val r = BackupHttpExecutor.executeJsonPost(
                    targetUrl = URL(targetUrl),
                    apiKey = apiKey,
                    payloadBytes = payload,
                    handle = handle,
                    isStillActive = {
                        isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                    }
                )
                if (r.statusCode == 401 || r.statusCode == 403) {
                    throw ImmichAuthRejectedException(
                        r.statusCode,
                        "云相册授权已失效（HTTP ${r.statusCode}），自动备份已停止，请重新登录并开启"
                    )
                }
                if (isTransientHttpStatus(r.statusCode)) {
                    throw TransientHttpException(r.statusCode, r.bodyText.take(200))
                }
                if (r.statusCode !in 200..299) {
                    throw RuntimeException("去重检查失败 HTTP ${r.statusCode}: ${r.bodyText.take(200)}")
                }
                r
            }
            val respObj = JSONObject(resp.bodyText)
            val results = respObj.optJSONArray("results") ?: JSONArray()
            for (j in 0 until results.length()) {
                val r = results.getJSONObject(j)
                if (r.optString("action") == "accept") {
                    acceptedIds.add(r.optString("id"))
                }
            }
            i += batchSize
        }
        return items.filter { acceptedIds.contains(it.id) }
    }

    private fun isoUtc(ms: Long): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date(ms))
    }

    private fun uploadAsset(
        ctx: Context,
        serverUrl: String,
        apiKey: String,
        item: MediaItem,
        expectedGen: Long,
        expectedBinding: String,
        requireEnabled: Boolean,
        handle: BackupCancellationHandle,
        onRetryWait: (attempt: Int, maxAttempts: Int, delayMs: Long, error: Throwable) -> Unit = { _, _, _, _ -> }
    ): String {
        val trustedBase = validateTrustedPhotosServerUrl(serverUrl)
        val boundary = "----FamilyHubImmich${UUID.randomUUID().toString().replace("-", "")}"
        val crlf = "\r\n"

        val headBuf = ByteArrayOutputStream()
        fun addTextField(fieldName: String, value: String) {
            headBuf.write("--$boundary$crlf".toByteArray())
            headBuf.write("Content-Disposition: form-data; name=\"$fieldName\"$crlf$crlf".toByteArray())
            headBuf.write(value.toByteArray(Charsets.UTF_8))
            headBuf.write(crlf.toByteArray())
        }

        addTextField("fileCreatedAt", isoUtc(item.createdMs))
        addTextField("fileModifiedAt", isoUtc(item.modifiedMs))
        addTextField("filename", item.name)

        val safeFileName = item.name.replace("\"", "_")
        headBuf.write("--$boundary$crlf".toByteArray())
        headBuf.write("Content-Disposition: form-data; name=\"assetData\"; filename=\"$safeFileName\"$crlf".toByteArray())
        headBuf.write("Content-Type: ${item.mime}$crlf$crlf".toByteArray())

        val tailBytes = "$crlf--$boundary--$crlf".toByteArray()

        val targetUrl = "$trustedBase/api/assets"
        validateTrustedPhotosServerUrl(targetUrl)

        val headBytes = headBuf.toByteArray()
        val resp = executeWithTransientRetry(
            retryDelaysMs = UPLOAD_RETRY_DELAYS_MS,
            isStillActive = {
                isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
            },
            onRetryWait = onRetryWait
        ) {
            val r = BackupHttpExecutor.executeStreamingMultipartUpload(
                targetUrl = URL(targetUrl),
                apiKey = apiKey,
                boundary = boundary,
                headBytes = headBytes,
                mediaStreamProvider = {
                    ctx.contentResolver.openInputStream(item.uri)
                        ?: throw RuntimeException("无法读取本地媒体文件")
                },
                tailBytes = tailBytes,
                handle = handle,
                isStillActive = {
                    isSessionStillActive(ctx, expectedGen, expectedBinding, apiKey, requireEnabled, handle)
                }
            )
            if (r.statusCode == 401 || r.statusCode == 403) {
                throw ImmichAuthRejectedException(
                    r.statusCode,
                    "云相册授权已失效（HTTP ${r.statusCode}），自动备份已停止，请重新登录并开启"
                )
            }
            if (isTransientHttpStatus(r.statusCode)) {
                throw TransientHttpException(r.statusCode, r.bodyText.take(200))
            }
            if (r.statusCode !in 200..299) {
                throw RuntimeException("HTTP ${r.statusCode}: ${r.bodyText.take(200)}")
            }
            r
        }
        val obj = try { JSONObject(resp.bodyText) } catch (_: Exception) { JSONObject() }
        return obj.optString("status", if (resp.statusCode == 200) "duplicate" else "created")
    }
}
