package org.orangehub.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.view.View
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    companion object {
        private const val BASE_HOST = OriginGuard.BASE_HOST
        private const val BASE_URL = OriginGuard.BASE_URL
        private const val PHOTOS_URL = PhotoBackupPrefs.DEFAULT_PHOTOS_URL
        private const val STATE_KEY_PENDING_NOTIF_TARGET = "fh_pending_notif_target"
        private const val STATE_KEY_PENDING_NOTIF_AUTH_DEFERRED = "fh_pending_notif_auth_deferred"
        private const val STATE_KEY_PENDING_NOTIF_SAVED_AT = "fh_pending_notif_saved_at"
        private const val STATE_KEY_CONSUMED_NOTIF_TOKENS = "fh_consumed_notif_tokens"
        private const val STATE_KEY_MOBILE_OAUTH_IN_FLIGHT = "fh_mobile_oauth_in_flight"
        private const val STATE_KEY_LOGIN_ATTEMPT_ID = "fh_notif_login_attempt_id"
        private const val STATE_KEY_LAST_TRUSTED_URL = "fh_last_trusted_url"
        private val SHA256_HEX_RE = Regex("^[0-9a-fA-F]{64}$")

        // Internal test hooks for instrumented Activity recreation tests (null in production)
        @Volatile
        internal var testCanRequestPackageInstallsOverride: (() -> Boolean)? = null
        @Volatile
        internal var testVerifyApkSignatureOverride: ((File) -> Boolean)? = null
        @Volatile
        internal var testLaunchInstallerOverride: ((VerifiedApkArtifact) -> Unit)? = null
    }

    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar

    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    /** 文件共享页「选择文件夹」：最近一次遍历出的清单，网页在 input change 后用 takePickedFolder 取走（只取一次）。 */
    private var pickedFolderManifest: String? = null
    private var pickedFolderAt = 0L

    /** 文件夹选择专用回调（与普通文件选择分开，绝不把文件夹结果交给别的 input）。 */
    private var folderPathCallback: ValueCallback<Array<Uri>>? = null

    /** 正在进行的那一次文件夹选择（从打开选择器到交回文件）；同一时间只允许一次，结束前的新请求直接拒绝。 */
    private var folderPickRequestId: String? = null
    private var pendingWebPermission: PermissionRequest? = null
    private var lastBackPressedAt = 0L
    private var isWebViewLoading = false
    private var currentLoadingUrl: String? = null

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var pendingNotifPollRunnable: Runnable? = null
    private var pendingNotifWatchdogRunnable: Runnable? = null

    private val pendingShareQueue = PendingShareBatchQueue()
    private val notificationDeepLinkController: NotificationDeepLinkController by lazy {
        NotificationDeepLinkController(
            baseOrigin = BASE_URL,
            deferredStore = NotificationPrefs.deferredOAuthTargetStore(this, BASE_URL),
            monotonicClockMs = { SystemClock.elapsedRealtime() }
        )
    }

    private fun cancelPendingNotificationPoll() {
        pendingNotifPollRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingNotifPollRunnable = null
        pendingNotifWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingNotifWatchdogRunnable = null
    }

    private fun armNotificationTicketWatchdog(ticket: PendingJsDispatch) {
        pendingNotifWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingNotifWatchdogRunnable = null
        if (isDestroyed || isFinishing || !::webView.isInitialized) return
        if (!notificationDeepLinkController.isTicketStillActive(ticket)) return
        val remainingMs = notificationDeepLinkController.currentTicketRemainingDeadlineMs(ticket)
        val watchdog = Runnable {
            pendingNotifWatchdogRunnable = null
            if (isDestroyed || isFinishing || !::webView.isInitialized) return@Runnable
            val outcome = notificationDeepLinkController.onTicketWatchdogTimeout(ticket)
            if (outcome.action == NotificationJsCallbackAction.CONTINUE_POLLING && outcome.pollDelayMs > 0L) {
                armNotificationTicketWatchdog(ticket)
                return@Runnable
            }
            if (outcome.action != NotificationJsCallbackAction.DISCARD_STALE) {
                cancelPendingNotificationPoll()
                applyNotificationJsCallbackOutcome(outcome)
            }
        }
        pendingNotifWatchdogRunnable = watchdog
        mainHandler.postDelayed(watchdog, remainingMs.coerceAtLeast(1L))
    }

    internal val apkUpdateCoordinator: ApkUpdateCoordinator by lazy {
        ApkUpdateCoordinator(
            updateDir = File(cacheDir, "updates"),
            expectedPackageName = packageName,
            pendingStore = SharedPrefsPendingInstallStore(
                getSharedPreferences("family_hub_pending_apk_install", Context.MODE_PRIVATE)
            )
        )
    }

    internal val apkInstallFlowController: ApkInstallFlowController by lazy {
        ApkInstallFlowController(
            coordinator = apkUpdateCoordinator,
            canRequestPackageInstalls = {
                testCanRequestPackageInstallsOverride?.invoke()
                    ?: (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls())
            },
            verifyApkSignature = { apkFile ->
                testVerifyApkSignatureOverride?.invoke(apkFile) ?: verifyDownloadedApkSignature(apkFile)
            },
            launchSettings = {
                Toast.makeText(this, "请先开启「允许安装未知应用」，返回后自动继续安装", Toast.LENGTH_LONG).show()
                val settingsIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName")
                )
                installPermissionLauncher.launch(settingsIntent)
            },
            launchInstaller = { artifact ->
                val override = testLaunchInstallerOverride
                if (override != null) {
                    override(artifact)
                } else {
                    val contentUri = FileProvider.getUriForFile(this, "$packageName.fileprovider", artifact.file)
                    val installIntent = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(contentUri, "application/vnd.android.package-archive")
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    emitUpdateProgress(100, "校验通过，正在拉起系统安装器…", downloading = false)
                    startActivity(installIntent)
                }
            },
            onPermissionDenied = {
                emitUpdateProgress(0, "未授予安装权限", "请开启「允许来自此来源的应用」后再点击安装", downloading = false)
                Toast.makeText(this, "请开启「允许来自此来源的应用」后再点击安装", Toast.LENGTH_LONG).show()
            },
            onVerificationFailed = { reason ->
                emitUpdateProgress(0, "安装校验失败", reason, downloading = false)
                Toast.makeText(this, reason, Toast.LENGTH_LONG).show()
            }
        )
    }

    private val installPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            apkInstallFlowController.onInstallPermissionResult()
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = filePathCallback
            filePathCallback = null
            if (cb == null) return@registerForActivityResult

            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }
            val data = result.data!!
            val uris = mutableListOf<Uri>()
            val clip = data.clipData
            if (clip != null && clip.itemCount > 0) {
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    /**
     * 网页的文件夹选择（accept 标记为 NativeFolderPick.ACCEPT_MARKER）改走系统目录选择器：后台遍历后把文件 URI 按顺序交给
     * WebView，清单留给网页核对。空文件夹 / 超过 5000 个文件 / 读不出时不交任何文件，并把原因告诉网页（绝不静默）。
     */
    private val folderTreeLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = folderPathCallback
            folderPathCallback = null
            val requestId = folderPickRequestId
            if (cb == null || requestId == null) {
                cb?.onReceiveValue(null)
                folderPickRequestId = null
                return@registerForActivityResult
            }
            // 本次选择结束（无论结果如何）：先交回结果再放行下一次
            fun finish(uris: Array<Uri>?, failure: JSONObject?) {
                if (folderPickRequestId == requestId) folderPickRequestId = null
                cb.onReceiveValue(uris)
                if (failure != null) notifyWebFolderPick(failure)
            }
            val tree = result.data?.data
            if (result.resultCode != Activity.RESULT_OK || tree == null) {
                finish(null, NativeFolderPick.failure("", requestId, cancelled = true))
                return@registerForActivityResult
            }
            val source = SafFolderSource.forTree(contentResolver, tree)
            if (source == null) {
                finish(null, NativeFolderPick.failure("无法读取这个文件夹，请重新选择", requestId))
                return@registerForActivityResult
            }
            val slowHint = Runnable { Toast.makeText(this, "正在读取文件夹…", Toast.LENGTH_SHORT).show() }
            mainHandler.postDelayed(slowHint, 700)
            val submitted = DropIo.submit(ioExecutor) {
                var failure: String? = null
                var manifest: String? = null
                var uris: Array<Uri>? = null
                try {
                    // 上传不受 50 MB / 1 GB 打包上限约束（网页按服务器单次上限另行核对），只限文件数；空文件夹不上传，不计条目
                    val scan = FolderWalker.scan(
                        source, source.rootId, source.displayName(source.rootId),
                        maxTotalBytes = Long.MAX_VALUE, maxEntries = Int.MAX_VALUE
                    )
                    val block = scan.block
                    if (block != null) {
                        failure = NativeFolderPick.uploadMessage(block)
                    } else {
                        // 只凭文件名 + 大小分不清的条目，附上内容摘要让网页逐个核对；读太多就整批拒绝
                        val ambiguous = NativeFolderPick.ambiguousIndices(scan)
                        val bytes = ambiguous.sumOf { scan.files[it].size.coerceAtLeast(0L) }
                        if (bytes > NativeFolderPick.MAX_DIGEST_BYTES) {
                            failure = "文件夹里同名同大小的文件太多，无法逐一核对，请分批选择"
                        } else {
                            val digests = HashMap<Int, String>()
                            for (i in ambiguous) {
                                val d = source.open(scan.files[i].handle)?.use { NativeFolderPick.sha256Hex(it) }
                                if (d == null) {
                                    failure = "无法读取「${scan.rootName}/${scan.files[i].relPath}」，未添加任何文件，请重新选择"
                                    break
                                }
                                digests[i] = d
                            }
                            if (failure == null) {
                                manifest = NativeFolderPick.manifest(UUID.randomUUID().toString(), scan, requestId, digests).toString()
                                uris = scan.files.map { source.documentUri(it.handle) }.toTypedArray()
                            }
                        }
                    }
                } catch (_: Exception) {
                    failure = "读取文件夹失败，请重试"
                }
                runOnUiThread {
                    mainHandler.removeCallbacks(slowHint)
                    if (isDestroyed || isFinishing) {
                        finish(null, null)
                        return@runOnUiThread
                    }
                    if (manifest == null || uris == null) {
                        finish(null, NativeFolderPick.failure(failure ?: "读取文件夹失败，请重试", requestId))
                        return@runOnUiThread
                    }
                    pickedFolderManifest = manifest
                    pickedFolderAt = SystemClock.elapsedRealtime()
                    finish(uris, null)
                }
            }
            if (!submitted) {
                mainHandler.removeCallbacks(slowHint)
                finish(null, NativeFolderPick.failure("读取文件夹失败，请重试", requestId))
            }
        }

    /** 把文件夹选择失败的原因交给网页提示；网页不认识这个回调（旧版本网页）时退回原生 Toast。 */
    private fun notifyWebFolderPick(info: JSONObject) {
        val message = info.optString("message", "")
        if (!::webView.isInitialized || !isTrustedFamilyHubUiUrl(webView.url)) {
            if (message.isNotEmpty()) Toast.makeText(this, message, Toast.LENGTH_LONG).show()
            return
        }
        webView.evaluateJavascript(
            "(function(i){return typeof window.__onNativeFolderPicked__==='function'?(window.__onNativeFolderPicked__(i),true):false})($info)"
        ) { handled ->
            if (handled != "true" && message.isNotEmpty() && !isDestroyed) Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val req = pendingWebPermission
            pendingWebPermission = null
            if (req != null) {
                try {
                    if (granted) {
                        req.grant(req.resources)
                    } else {
                        req.deny()
                        Toast.makeText(this, "需要相机权限才能扫描二维码", Toast.LENGTH_SHORT).show()
                    }
                } catch (_: Exception) {
                }
            }
        }

    private val photoPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
            val ok = PhotoBackupWorker.hasMediaPermission(this)
            if (!ok) {
                Toast.makeText(this, "需要相册读取权限才能自动备份照片与视频", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "相册权限已授权", Toast.LENGTH_SHORT).show()
            }
            pushBackupStatusToWeb()
        }

    private val notifPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (!granted) {
                Toast.makeText(this, "请在系统设置中允许 Mikan Hub 发送通知", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "系统通知权限已授权", Toast.LENGTH_SHORT).show()
                NotificationHelper.syncSchedule(this)
            }
            pushNotificationStatusToWeb()
        }

    private val backupStatusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            pushBackupStatusToWeb()
        }
    }

    private val notifStatusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            pushNotificationStatusToWeb()
        }
    }

    private fun isTrustedBaseOrigin(rawUrl: String?): Boolean = OriginGuard.isTrustedBaseOrigin(rawUrl)

    private fun isTrustedFamilyHubUiUrl(rawUrl: String?): Boolean = OriginGuard.isTrustedFamilyHubUiUrl(rawUrl)

    private fun isTrustedPhotosOrigin(rawUrl: String?): Boolean = OriginGuard.isTrustedPhotosOrigin(rawUrl)

    private fun pushBackupStatusToWeb() {
        runOnUiThread {
            if (::webView.isInitialized && isTrustedFamilyHubUiUrl(webView.url)) {
                webView.evaluateJavascript(
                    "window.__onPhotoBackupStatus__ && window.__onPhotoBackupStatus__()",
                    null
                )
            }
        }
    }

    private fun pushNotificationStatusToWeb() {
        runOnUiThread {
            if (::webView.isInitialized && isTrustedFamilyHubUiUrl(webView.url)) {
                webView.evaluateJavascript(
                    "window.__onNotificationStatus__ && window.__onNotificationStatus__()",
                    null
                )
            }
        }
    }

    private fun sendBridgeReply(replyProxy: JavaScriptReplyProxy, id: String, ok: Boolean, result: Any?, error: String? = null) {
        if (id.isEmpty()) return
        val payload = JSONObject().apply {
            put("id", id)
            put("ok", ok)
            if (ok) {
                put("result", result ?: JSONObject.NULL)
            } else {
                put("error", error ?: "bridge_error")
            }
        }.toString()
        runOnUiThread {
            if (!isDestroyed && !isFinishing && ::webView.isInitialized && isTrustedFamilyHubUiUrl(webView.url)) {
                try {
                    replyProxy.postMessage(payload)
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handleNativeWebMessage(
        view: WebView,
        rawData: String?,
        sourceOrigin: String?,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy
    ) {
        // Strict B1 frame & origin authentication: reject any subframe or untrusted origin.
        if (!OriginGuard.authorizeWebMessage(sourceOrigin, isMainFrame, view.url)) {
            return
        }
        if (rawData.isNullOrBlank()) return

        val req = try {
            JSONObject(rawData)
        } catch (_: Exception) {
            return
        }
        val reqId = req.optString("id", "")
        val method = req.optString("method", "").trim()
        val args = req.optJSONObject("args") ?: JSONObject()

        when (method) {
            "getBridgeCapabilities" -> {
                val caps = JSONObject().apply {
                    put("protocolVersion", 2)
                    put("appVersion", BuildConfig.VERSION_NAME)
                    put("appVersionCode", BuildConfig.VERSION_CODE)
                    put("sharedFileBatchId", true)
                    put("sharedFileClearReceipt", true)
                    put("strictNotifClearBasis", true)
                    put("accountSwitchIsolation", true)
                    // 文件共享页可通过系统目录选择器上传整个文件夹（保留目录结构）
                    put("nativeFolderPicker", true)
                }
                sendBridgeReply(replyProxy, reqId, true, caps.toString())
            }

            "takePickedFolder" -> {
                // 只取一次；过期的清单作废，防止下一次普通选文件误配旧清单
                val manifest = pickedFolderManifest?.takeIf { SystemClock.elapsedRealtime() - pickedFolderAt <= NativeFolderPick.MANIFEST_TTL_MS }
                pickedFolderManifest = null
                sendBridgeReply(replyProxy, reqId, true, manifest)
            }

            "startOAuth" -> {
                val provider = args.optString("provider", "microsoft").ifBlank { "microsoft" }
                openCustomTabOAuth(provider)
                sendBridgeReply(replyProxy, reqId, true, true)
            }

            "shareText" -> {
                val title = args.optString("title", "")
                val text = args.optString("text", "")
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title)
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                startActivity(Intent.createChooser(sendIntent, "分享到"))
                sendBridgeReply(replyProxy, reqId, true, true)
            }

            "getPendingSharedFiles" -> {
                val arr = JSONArray()
                val batch = pendingShareQueue.peek()
                if (batch != null) {
                    for (item in batch.items) {
                        arr.put(JSONObject().apply {
                            put("batchId", batch.batchId)
                            put("name", item.name)
                            put("mime", item.mime)
                            put("size", item.size)
                        })
                    }
                }
                sendBridgeReply(replyProxy, reqId, true, arr.toString())
            }

            "readSharedFileChunk" -> {
                val batchId = args.optString("batchId", "").ifBlank { null }
                val index = args.optInt("index", -1)
                val offset = args.optLong("offset", -1L)
                val length = args.optInt("length", 0)
                ioExecutor.execute {
                    val b64 = try {
                        val buf = pendingShareQueue.readChunk(batchId, index, offset, length)
                        if (buf == null || buf.isEmpty()) "" else Base64.encodeToString(buf, Base64.NO_WRAP)
                    } catch (_: Exception) {
                        ""
                    }
                    sendBridgeReply(replyProxy, reqId, true, b64)
                }
            }

            "clearPendingSharedFiles" -> {
                val batchId = args.optString("batchId", "").ifBlank { null }
                val removal = pendingShareQueue.removeBatchStrict(batchId)
                if (removal.removedItems.isNotEmpty()) {
                    ioExecutor.execute {
                        for (item in removal.removedItems) {
                            try {
                                item.file.delete()
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
                val receipt = JSONObject().apply {
                    put("ok", true)
                    put("cleared", removal.cleared)
                    put("batchId", removal.batchId)
                    put("removedCount", removal.removedCount)
                    put("remainingBatches", removal.remainingBatches)
                    put("replayed", removal.replayed)
                }
                sendBridgeReply(replyProxy, reqId, true, receipt.toString())
            }

            "getAppVersion" -> {
                sendBridgeReply(replyProxy, reqId, true, BuildConfig.VERSION_NAME)
            }

            "getAppVersionCode" -> {
                sendBridgeReply(replyProxy, reqId, true, BuildConfig.VERSION_CODE)
            }

            "downloadAndInstallUpdate" -> {
                val apkUrl = args.optString("apkUrl", "")
                val fileName = args.optString("fileName", "MikanHub-latest.apk")
                val expectedSha256 = if (args.has("expectedSha256")) args.optString("expectedSha256", "") else null
                startInAppApkUpdate(apkUrl, fileName, expectedSha256)
                sendBridgeReply(replyProxy, reqId, true, true)
            }

            "openCloudPhotos" -> {
                if (!BuildConfig.IMMICH_ENABLED || PHOTOS_URL.isBlank()) {
                    sendBridgeReply(replyProxy, reqId, false, null, "immich_disabled")
                    return
                }
                val rawUrl = if (args.has("url")) args.optString("url", "") else ""
                val candidate = if (rawUrl.isNotBlank()) rawUrl.trim() else PHOTOS_URL
                if (isTrustedPhotosOrigin(candidate)) {
                    val launched = openThemedCustomTab(candidate)
                    sendBridgeReply(replyProxy, reqId, true, launched)
                } else {
                    sendBridgeReply(replyProxy, reqId, false, null, "untrusted_photos_origin")
                }
            }

            "hasPhotoPermission" -> {
                sendBridgeReply(replyProxy, reqId, true, PhotoBackupWorker.hasMediaPermission(this))
            }

            "requestPhotoPermission" -> {
                requestMediaPermissionsNative()
                sendBridgeReply(replyProxy, reqId, true, true)
            }

            "listPhotoBuckets" -> {
                ioExecutor.execute {
                    val json = PhotoBackupWorker.listBuckets(this).toString()
                    sendBridgeReply(replyProxy, reqId, true, json)
                }
            }

            "getPhotoBackupStatus" -> {
                val hasPerm = PhotoBackupWorker.hasMediaPermission(this)
                val statusJson = PhotoBackupPrefs.toStatusJson(this, hasPerm).toString()
                sendBridgeReply(replyProxy, reqId, true, statusJson)
            }

            "configurePhotoBackup" -> {
                val cfgObj = when {
                    args.has("config") && args.optJSONObject("config") != null -> args.optJSONObject("config")!!
                    args.has("configJson") -> try {
                        JSONObject(args.optString("configJson", "{}"))
                    } catch (_: Exception) {
                        JSONObject()
                    }
                    else -> args
                }
                // Always ignore JS-supplied serverUrl; PhotoBackupPrefs enforces hardcoded PHOTOS_URL.
                val apiKey = if (cfgObj.has("apiKey") && !cfgObj.isNull("apiKey")) cfgObj.optString("apiKey") else null
                val immichEmail = if (cfgObj.has("immichEmail") && !cfgObj.isNull("immichEmail")) cfgObj.optString("immichEmail") else null
                val enabled = if (cfgObj.has("enabled") && !cfgObj.isNull("enabled")) cfgObj.optBoolean("enabled") else null
                val wifiOnly = if (cfgObj.has("wifiOnly") && !cfgObj.isNull("wifiOnly")) cfgObj.optBoolean("wifiOnly") else null
                val chargingOnly = if (cfgObj.has("chargingOnly") && !cfgObj.isNull("chargingOnly")) cfgObj.optBoolean("chargingOnly") else null
                val clearCredentials = cfgObj.optBoolean("clearCredentials", false)
                val buckets = if (cfgObj.has("selectedBuckets") && !cfgObj.isNull("selectedBuckets")) {
                    val arr = cfgObj.optJSONArray("selectedBuckets")
                    val list = mutableListOf<String>()
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val s = arr.optString(i)
                            if (s.isNotBlank()) list.add(s)
                        }
                    }
                    list
                } else null

                val result = PhotoBackupPrefs.saveConfig(
                    ctx = this,
                    apiKey = apiKey,
                    immichEmail = immichEmail,
                    enabled = enabled,
                    wifiOnly = wifiOnly,
                    chargingOnly = chargingOnly,
                    selectedBuckets = buckets,
                    clearCredentials = clearCredentials
                )
                if (result.shouldCancelRunningWork || !result.persisted) {
                    PhotoBackupWorker.cancelAllWork(this)
                }
                if (!result.persisted) {
                    sendBridgeReply(replyProxy, reqId, false, null, "prefs_commit_failed")
                    return
                }
                PhotoBackupWorker.syncSchedule(this)
                val hasPerm = PhotoBackupWorker.hasMediaPermission(this)
                val statusJson = PhotoBackupPrefs.toStatusJson(this, hasPerm).toString()
                sendBridgeReply(replyProxy, reqId, true, statusJson)
            }

            "triggerPhotoBackupNow" -> {
                if (!PhotoBackupWorker.hasMediaPermission(this)) {
                    requestMediaPermissionsNative()
                    sendBridgeReply(replyProxy, reqId, true, false)
                    return
                }
                val ok = PhotoBackupWorker.triggerNow(this)
                if (ok) {
                    Toast.makeText(this, "已开始后台增量备份相册…", Toast.LENGTH_SHORT).show()
                }
                sendBridgeReply(replyProxy, reqId, true, ok)
            }

            "clearPhotoBackupError" -> {
                PhotoBackupPrefs.clearLastError(this)
                val hasPerm = PhotoBackupWorker.hasMediaPermission(this)
                val statusJson = PhotoBackupPrefs.toStatusJson(this, hasPerm).toString()
                sendBridgeReply(replyProxy, reqId, true, statusJson)
            }

            "getNotificationStatus" -> {
                val hasPerm = NotificationHelper.hasNotificationPermission(this)
                sendBridgeReply(replyProxy, reqId, true, NotificationPrefs.toStatusJson(this, hasPerm).toString())
            }

            "requestNotificationPermission" -> {
                runOnUiThread {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        if (!NotificationHelper.hasNotificationPermission(this)) {
                            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            return@runOnUiThread
                        }
                    }
                    NotificationHelper.syncSchedule(this)
                    pushNotificationStatusToWeb()
                }
                sendBridgeReply(replyProxy, reqId, true, true)
            }

            "configureNotifications" -> {
                val cfgObj = when {
                    args.has("config") && args.optJSONObject("config") != null -> args.optJSONObject("config")!!
                    args.has("configJson") -> try {
                        JSONObject(args.optString("configJson", "{}"))
                    } catch (_: Exception) {
                        JSONObject()
                    }
                    else -> args
                }
                val persisted = try {
                    // Always enforce trusted BASE_URL; ignore arbitrary JS-supplied serverUrl (B4 hardening).
                    val deviceId = if (cfgObj.has("deviceId") && !cfgObj.isNull("deviceId")) cfgObj.optString("deviceId") else null
                    val deviceToken = if (cfgObj.has("deviceToken") && !cfgObj.isNull("deviceToken")) cfgObj.optString("deviceToken") else null
                    val enabled = if (cfgObj.has("enabled") && !cfgObj.isNull("enabled")) cfgObj.optBoolean("enabled") else null
                    val instantMode = if (cfgObj.has("instantMode") && !cfgObj.isNull("instantMode")) cfgObj.optBoolean("instantMode") else null
                    val clearCredentials = cfgObj.optBoolean("clearCredentials", false)
                    var clearAuditReason: String? = null
                    if (clearCredentials) {
                        val clearReason = if (cfgObj.has("clearReason") && !cfgObj.isNull("clearReason")) {
                            cfgObj.optString("clearReason", "")
                        } else {
                            null
                        }
                        val serverRevokedRaw = if (cfgObj.has("serverRevocationConfirmed") && !cfgObj.isNull("serverRevocationConfirmed")) {
                            cfgObj.opt("serverRevocationConfirmed")
                        } else {
                            null
                        }
                        val decision = NotificationClearGuard.authorizeCredentialClear(
                            clearReason = clearReason,
                            serverRevocationConfirmedRaw = serverRevokedRaw,
                            isLocallyRegistered = NotificationPrefs.isRegistered(this),
                            localDeviceId = NotificationPrefs.getDeviceId(this)
                        )
                        if (!decision.allowed) {
                            sendBridgeReply(replyProxy, reqId, false, null, decision.error)
                            return
                        }
                        clearAuditReason = decision.auditReason
                    }

                    val ok = NotificationPrefs.saveConfig(
                        this,
                        serverUrl = BASE_URL,
                        deviceId = deviceId,
                        deviceToken = deviceToken,
                        enabled = enabled,
                        instantMode = instantMode,
                        clearCredentials = clearCredentials,
                        clearAuditReason = clearAuditReason
                    )
                    if (clearCredentials && ok) {
                        cancelPendingNotificationPoll()
                        notificationDeepLinkController.onLogoutOrAccountChanged()
                        NotificationPrefs.clearDeferredOAuthDeepLink(this)
                    }
                    if (clearCredentials || !ok) {
                        NotificationHelper.stopPushService(this)
                    }
                    NotificationHelper.syncSchedule(this)
                    ok
                } catch (_: Exception) {
                    NotificationHelper.stopPushService(this)
                    false
                }
                if (!persisted) {
                    sendBridgeReply(replyProxy, reqId, false, null, "notif_prefs_commit_failed")
                    return
                }
                val hasPerm = NotificationHelper.hasNotificationPermission(this)
                sendBridgeReply(replyProxy, reqId, true, NotificationPrefs.toStatusJson(this, hasPerm).toString())
            }

            "isolateAccountNotifications" -> {
                val expectedDeviceId = args.optString("expectedDeviceId", "").trim()
                val reason = args.optString("reason", "").trim()
                val decision = NotificationClearGuard.authorizeAccountSwitchIsolation(
                    reason = reason,
                    expectedDeviceId = expectedDeviceId,
                    localDeviceId = NotificationPrefs.getDeviceId(this)
                )
                if (!decision.allowed) {
                    sendBridgeReply(replyProxy, reqId, false, null, decision.error)
                    return
                }
                val persisted = try {
                    val ok = NotificationPrefs.saveConfig(
                        this,
                        serverUrl = BASE_URL,
                        enabled = false,
                        clearCredentials = true,
                        clearAuditReason = decision.auditReason
                    )
                    if (ok) {
                        cancelPendingNotificationPoll()
                        notificationDeepLinkController.onLogoutOrAccountChanged()
                        NotificationPrefs.clearDeferredOAuthDeepLink(this)
                    }
                    NotificationHelper.stopPushService(this)
                    NotificationHelper.syncSchedule(this)
                    ok
                } catch (_: Exception) {
                    NotificationHelper.stopPushService(this)
                    false
                }
                if (!persisted) {
                    sendBridgeReply(replyProxy, reqId, false, null, "notif_isolation_commit_failed")
                    return
                }
                val hasPerm = NotificationHelper.hasNotificationPermission(this)
                sendBridgeReply(replyProxy, reqId, true, NotificationPrefs.toStatusJson(this, hasPerm).toString())
            }

            "pollNotificationsNow" -> {
                sendBridgeReply(replyProxy, reqId, true, NotificationHelper.pollNow(this))
            }

            else -> {
                sendBridgeReply(replyProxy, reqId, false, null, "unknown_method")
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        WorkUpgradeMigration.runIfNeededAsync(this)

        webView = findViewById(R.id.webView)
        progressBar = findViewById(R.id.progressBar)

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = "$userAgentString FamilyHubAndroid/${BuildConfig.VERSION_NAME}"
        }

        // B1 + R2-B3 Hardening: Use origin-bound WebViewCompat.addWebMessageListener ONLY;
        // fail closed if unavailable by revoking saved backup credentials, disconnecting transfers, and cancelling all work.
        val secureChannelSupported =
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
                PhotoBackupWorker.isSecureChannelSupported()
        if (secureChannelSupported) {
            WebViewCompat.addWebMessageListener(
                webView,
                OriginGuard.CHANNEL_NAME,
                setOf(BASE_URL)
            ) { view, message, sourceOrigin, isMainFrame, replyProxy ->
                handleNativeWebMessage(view, message.data, sourceOrigin.toString(), isMainFrame, replyProxy)
            }
        } else {
            PhotoBackupWorker.failClosedWithoutSecureChannel(this)
            Toast.makeText(this, "当前系统 WebView 不支持安全通信通道，已禁用原生扩展能力并停止自动备份", Toast.LENGTH_LONG).show()
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url ?: return false
                val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: ""

                if (scheme == BuildConfig.MOBILE_URL_SCHEME) {
                    handleDeepLink(uri)
                    return true
                }

                // Route OAuth login through Chrome Custom Tabs (required by Google OAuth & better for Microsoft MFA)
                if (isTrustedBaseOrigin(uri.toString()) && uri.path?.startsWith("/api/oauth/auth/") == true) {
                    val provider = uri.lastPathSegment ?: "microsoft"
                    openCustomTabOAuth(provider)
                    return true
                }

                // Keep ONLY trusted Family Hub UI & OAuth handoff routes inside the privileged WebView.
                // Hosted artifacts (/a/*) and all other routes MUST open outside the privileged WebView.
                if (OriginGuard.isAllowedWebViewNavigationUrl(uri.toString())) {
                    return false
                }
                if (isTrustedBaseOrigin(uri.toString())) {
                    openThemedCustomTab(uri.toString())
                    return true
                }
                if (scheme == "http" || scheme == "https") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Exception) {
                    }
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                cancelPendingNotificationPoll()
                notificationDeepLinkController.beginNavigation(url)
                isWebViewLoading = true
                currentLoadingUrl = url
            }

            override fun onPageFinished(view: WebView, url: String?) {
                val liveUrl = view.url
                val correlated = notificationDeepLinkController.onPageFinishedObserved(
                    liveWebViewUrl = liveUrl,
                    pageFinishedUrl = url,
                    isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) }
                )
                if (!correlated) {
                    return
                }
                isWebViewLoading = false
                currentLoadingUrl = null
                progressBar.visibility = View.GONE
                CookieManager.getInstance().flush()
                // 登录完成 / 换号后静默登记瞬传设备（有节流，会话指纹变化时立即登记）
                if (isTrustedFamilyHubUiUrl(liveUrl)) DropDeviceRegistrar.registerAsync(this@MainActivity)
                val docToken = notificationDeepLinkController.currentCommittedDocToken()
                if (docToken != null &&
                    !notificationDeepLinkController.isCurrentNavigationFailed() &&
                    isTrustedFamilyHubUiUrl(liveUrl)
                ) {
                    view.evaluateJavascript(
                        NotificationDeepLinkDispatcher.buildStampDocTokenScript(docToken),
                        null
                    )
                } else if (notificationDeepLinkController.shouldProbeHealthyCommitAfterPreCommitError(
                        liveWebViewUrl = liveUrl,
                        isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) }
                    )
                ) {
                    val capturedGen = notificationDeepLinkController.currentNavigationGeneration()
                    val capturedLoadId = notificationDeepLinkController.currentMainFrameLoadId()
                    val previousDocToken = notificationDeepLinkController.previousCommittedDocToken()
                    view.evaluateJavascript(
                        NotificationDeepLinkDispatcher.buildHealthyHubDocumentProbeScript(
                            expectedOrigin = BASE_URL,
                            previousDocToken = previousDocToken
                        )
                    ) { rawProbe ->
                        if (isDestroyed || isFinishing || !::webView.isInitialized) return@evaluateJavascript
                        val probeStatus = NotificationDeepLinkDispatcher.parseHealthyHubDocumentProbeStatus(rawProbe)
                        val probeLiveUrl = webView.url
                        val recoveredToken = notificationDeepLinkController.onVerifiedHealthyCommitAfterPreCommitError(
                            expectedGeneration = capturedGen,
                            expectedMainFrameLoadId = capturedLoadId,
                            liveWebViewUrl = probeLiveUrl,
                            probeStatus = probeStatus,
                            isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) }
                        )
                        if (recoveredToken != null && isTrustedFamilyHubUiUrl(probeLiveUrl)) {
                            webView.evaluateJavascript(
                                NotificationDeepLinkDispatcher.buildStampDocTokenScript(recoveredToken),
                                null
                            )
                            if (pendingShareQueue.isNotEmpty()) {
                                webView.evaluateJavascript(
                                    "window.__onAndroidShareReceived__ && window.__onAndroidShareReceived__()",
                                    null
                                )
                            }
                            tryDispatchPendingNotificationTarget(pageFinishedUrl = probeLiveUrl)
                        }
                    }
                    return
                }
                if (!notificationDeepLinkController.isCurrentNavigationFailed() &&
                    pendingShareQueue.isNotEmpty() &&
                    isTrustedFamilyHubUiUrl(liveUrl)
                ) {
                    view.evaluateJavascript(
                        "window.__onAndroidShareReceived__ && window.__onAndroidShareReceived__()",
                        null
                    )
                }
                tryDispatchPendingNotificationTarget(pageFinishedUrl = url)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (request.isForMainFrame) {
                    val correlated = notificationDeepLinkController.onMainFrameTransportError(
                        requestUrl = request.url?.toString(),
                        liveWebViewUrl = view.url
                    )
                    if (correlated) {
                        cancelPendingNotificationPoll()
                        isWebViewLoading = false
                        currentLoadingUrl = null
                        progressBar.visibility = View.GONE
                    }
                }
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse
            ) {
                if (request.isForMainFrame) {
                    val correlated = notificationDeepLinkController.onMainFrameHttpError(
                        statusCode = errorResponse.statusCode,
                        requestUrl = request.url?.toString(),
                        liveWebViewUrl = view.url
                    )
                    if (correlated) {
                        cancelPendingNotificationPoll()
                        isWebViewLoading = false
                        currentLoadingUrl = null
                        progressBar.visibility = View.GONE
                    }
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onShowFileChooser(
                webView: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                // 0. 文件共享页「选择文件夹」：只接受可信 Hub 页面发起的请求；同一时间只允许一次选择
                if (NativeFolderPick.isFolderRequest(params.acceptTypes)) {
                    if (!isTrustedFamilyHubUiUrl(webView.url)) {
                        callback.onReceiveValue(null)
                        return true
                    }
                    val busy = folderPickRequestId
                    if (busy != null) {
                        callback.onReceiveValue(null)
                        notifyWebFolderPick(NativeFolderPick.failure("正在读取上一个文件夹，请稍候", busy, busy = true))
                        return true
                    }
                    val requestId = UUID.randomUUID().toString()
                    folderPickRequestId = requestId
                    folderPathCallback = callback
                    pickedFolderManifest = null
                    return try {
                        folderTreeLauncher.launch(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE))
                        true
                    } catch (_: Exception) {
                        folderPathCallback = null
                        folderPickRequestId = null
                        Toast.makeText(this@MainActivity, "这台设备没有可用的文件夹选择器", Toast.LENGTH_LONG).show()
                        false
                    }
                }

                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback

                val acceptTypes = (params.acceptTypes ?: emptyArray())
                    .flatMap { it.split(",") }
                    .map { it.trim().lowercase(Locale.ROOT) }
                    .filter { it.isNotEmpty() && it != "*/*" }
                val allowMultiple = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val wantsImages = acceptTypes.any { it.startsWith("image/") }
                val wantsVideos = acceptTypes.any { it.startsWith("video/") }
                val mediaOnly = acceptTypes.isNotEmpty() &&
                    acceptTypes.all { it.startsWith("image/") || it.startsWith("video/") }

                // 1. For Cloud Photos / media-only inputs on Android 13+, use native System Photo Picker
                //    (strictly shows only photos/videos + 1-tap multi-select grid!)
                if (mediaOnly && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val photoIntent = Intent(MediaStore.ACTION_PICK_IMAGES).apply {
                        if (wantsImages && !wantsVideos) {
                            type = "image/*"
                        } else if (wantsVideos && !wantsImages) {
                            type = "video/*"
                        }
                        if (allowMultiple) {
                            putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit())
                        }
                    }
                    try {
                        fileChooserLauncher.launch(photoIntent)
                        return true
                    } catch (_: Exception) {
                        // Fall through to ACTION_OPEN_DOCUMENT with strict EXTRA_MIME_TYPES
                    }
                }

                // 2. Direct ACTION_OPEN_DOCUMENT (no createChooser wrapper!) so EXTRA_ALLOW_MULTIPLE
                //    and EXTRA_MIME_TYPES work reliably on Samsung One UI / MIUI / stock Android.
                val docIntent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                    if (mediaOnly) {
                        val mimes = mutableListOf<String>()
                        if (wantsImages) mimes.add("image/*")
                        if (wantsVideos) mimes.add("video/*")
                        if (mimes.size == 1) {
                            type = mimes[0]
                        } else {
                            type = "*/*"
                            putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                        }
                    } else if (acceptTypes.size == 1 && acceptTypes[0].contains("/")) {
                        type = acceptTypes[0]
                    } else if (acceptTypes.isNotEmpty() && acceptTypes.all { it.contains("/") }) {
                        type = "*/*"
                        putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                    } else {
                        type = "*/*"
                    }
                }
                return try {
                    fileChooserLauncher.launch(docIntent)
                    true
                } catch (_: Exception) {
                    filePathCallback = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                val needsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                if (!needsCamera ||
                    !isTrustedBaseOrigin(request.origin?.toString()) ||
                    !isTrustedFamilyHubUiUrl(webView.url)
                ) {
                    request.deny()
                    return
                }
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA)
                    == PackageManager.PERMISSION_GRANTED
                ) {
                    request.grant(request.resources)
                } else {
                    try {
                        pendingWebPermission?.deny()
                    } catch (_: Exception) {
                    }
                    pendingWebPermission = request
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingWebPermission == request) {
                    pendingWebPermission = null
                }
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            startNativeDownload(url, userAgent, contentDisposition, mimetype)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){ return window.__handleAndroidBack__ ? window.__handleAndroidBack__() : false; })()"
                ) { raw ->
                    if (raw == "true") return@evaluateJavascript
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        val now = System.currentTimeMillis()
                        if (now - lastBackPressedAt < 2000L) {
                            finish()
                        } else {
                            lastBackPressedAt = now
                            Toast.makeText(this@MainActivity, "再按一次返回键退出", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }
        })

        // R3-M3: Restore any bounded pending unknown-sources APK install record across Activity recreation/process kill
        val savedPendingInstall = readPendingInstallFromBundle(savedInstanceState)
        apkInstallFlowController.onActivityCreate(savedPendingInstall)
        notificationDeepLinkController.restoreSavedState(readNotificationDeepLinkStateFromBundle(savedInstanceState))

        val savedLastTrustedUrl = savedInstanceState
            ?.getString(STATE_KEY_LAST_TRUSTED_URL)
            ?.takeIf { isTrustedFamilyHubUiUrl(it) }
        val initialUrl = handleIncomingIntent(
            intent = intent,
            isColdStart = true,
            restoredFromSavedState = savedInstanceState != null
        ) ?: savedLastTrustedUrl ?: BASE_URL
        loadWebViewUrl(initialUrl)

        val filter = IntentFilter(PhotoBackupWorker.ACTION_STATUS_CHANGED)
        ContextCompat.registerReceiver(this, backupStatusReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)

        val notifFilter = IntentFilter(NotificationHelper.ACTION_STATUS_CHANGED)
        ContextCompat.registerReceiver(this, notifStatusReceiver, notifFilter, ContextCompat.RECEIVER_NOT_EXPORTED)

        // R2-B3 + R2-M2: Only sync schedule when secure channel is available; otherwise fail closed.
        if (secureChannelSupported) {
            PhotoBackupWorker.syncSchedule(this)
            NotificationHelper.syncSchedule(this)
        } else {
            PhotoBackupWorker.failClosedWithoutSecureChannel(this)
            NotificationHelper.stopPushService(this)
        }
    }

    override fun onResume() {
        super.onResume()
        // R3-M3: Reconcile any restored pending install record when no settings result callback was delivered
        // (safely re-verifies and launches if permission is granted, or discards so future updates are never blocked).
        apkInstallFlowController.onActivityResume()
        val oauthCancelled = notificationDeepLinkController.onActivityResumed()
        if (oauthCancelled) {
            cancelPendingNotificationPoll()
            NotificationPrefs.clearDeferredOAuthDeepLink(this)
        }
        if (NotificationPrefs.isEnabled(this) && NotificationPrefs.isRegistered(this)) {
            NotificationHelper.pollNow(this)
        }
        // 瞬传：已登录时后台静默登记本机并拉取发给本机的新条目（无需打开任何网页）
        DropDeviceRegistrar.registerAsync(this)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        val rec = apkInstallFlowController.onActivitySaveInstanceState()
        if (rec != null) {
            outState.putString(ApkUpdateCoordinator.STATE_KEY_ATTEMPT_ID, rec.attemptId)
            outState.putString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH, rec.filePath)
            outState.putString(ApkUpdateCoordinator.STATE_KEY_EXPECTED_SHA256, rec.expectedSha256)
            outState.putLong(ApkUpdateCoordinator.STATE_KEY_FILE_SIZE, rec.fileSize)
            outState.putString(ApkUpdateCoordinator.STATE_KEY_PACKAGE_NAME, rec.packageName)
            outState.putLong(ApkUpdateCoordinator.STATE_KEY_CREATED_AT, rec.createdAtMs)
        }
        val notifState = notificationDeepLinkController.exportSavedState()
        if (!notifState.pendingTargetPath.isNullOrBlank() && !notifState.pendingIsAuthDeferred) {
            outState.putString(STATE_KEY_PENDING_NOTIF_TARGET, notifState.pendingTargetPath)
            outState.putLong(STATE_KEY_PENDING_NOTIF_SAVED_AT, notifState.pendingSavedAtMs)
        }
        outState.putBoolean(STATE_KEY_PENDING_NOTIF_AUTH_DEFERRED, notifState.pendingIsAuthDeferred)
        if (notifState.consumedTokens.isNotEmpty()) {
            outState.putStringArrayList(STATE_KEY_CONSUMED_NOTIF_TOKENS, ArrayList(notifState.consumedTokens))
        }
        outState.putBoolean(STATE_KEY_MOBILE_OAUTH_IN_FLIGHT, notifState.mobileOAuthInFlight)
        if (!notifState.loginAttemptId.isNullOrBlank()) {
            outState.putString(STATE_KEY_LOGIN_ATTEMPT_ID, notifState.loginAttemptId)
        }
        val liveUrl = if (::webView.isInitialized) webView.url else null
        if (isTrustedFamilyHubUiUrl(liveUrl)) {
            outState.putString(STATE_KEY_LAST_TRUSTED_URL, liveUrl)
        }
    }

    private fun readNotificationDeepLinkStateFromBundle(savedInstanceState: Bundle?): NotificationDeepLinkSavedState? {
        if (savedInstanceState == null) return null
        val pendingPath = savedInstanceState.getString(STATE_KEY_PENDING_NOTIF_TARGET)
        val consumed = savedInstanceState.getStringArrayList(STATE_KEY_CONSUMED_NOTIF_TOKENS) ?: emptyList<String>()
        val oauthInFlight = savedInstanceState.getBoolean(STATE_KEY_MOBILE_OAUTH_IN_FLIGHT, false)
        val loginAttemptId = savedInstanceState.getString(STATE_KEY_LOGIN_ATTEMPT_ID)
        val pendingIsAuthDeferred = savedInstanceState.getBoolean(STATE_KEY_PENDING_NOTIF_AUTH_DEFERRED, false)
        val pendingSavedAtMs = savedInstanceState.getLong(STATE_KEY_PENDING_NOTIF_SAVED_AT, 0L)
        return NotificationDeepLinkSavedState(
            pendingTargetPath = pendingPath,
            consumedTokens = consumed,
            mobileOAuthInFlight = oauthInFlight,
            loginAttemptId = loginAttemptId,
            pendingIsAuthDeferred = pendingIsAuthDeferred,
            pendingSavedAtMs = pendingSavedAtMs
        )
    }

    private fun readPendingInstallFromBundle(savedInstanceState: Bundle?): PendingInstallRecord? {
        if (savedInstanceState == null) return null
        val attemptId = savedInstanceState.getString(ApkUpdateCoordinator.STATE_KEY_ATTEMPT_ID)?.trim() ?: return null
        val filePath = savedInstanceState.getString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH)?.trim() ?: return null
        val expectedSha256 = savedInstanceState.getString(ApkUpdateCoordinator.STATE_KEY_EXPECTED_SHA256)?.trim() ?: return null
        val fileSize = savedInstanceState.getLong(ApkUpdateCoordinator.STATE_KEY_FILE_SIZE, -1L)
        val pkgName = savedInstanceState.getString(ApkUpdateCoordinator.STATE_KEY_PACKAGE_NAME)?.trim() ?: return null
        val createdAtMs = savedInstanceState.getLong(ApkUpdateCoordinator.STATE_KEY_CREATED_AT, -1L)
        if (attemptId.isBlank() || filePath.isBlank() || expectedSha256.isBlank() ||
            fileSize <= 0L || pkgName.isBlank() || createdAtMs <= 0L
        ) {
            return null
        }
        return PendingInstallRecord(
            attemptId = attemptId,
            filePath = filePath,
            expectedSha256 = expectedSha256,
            fileSize = fileSize,
            packageName = pkgName,
            createdAtMs = createdAtMs
        )
    }

    override fun onDestroy() {
        cancelPendingNotificationPoll()
        try {
            unregisterReceiver(backupStatusReceiver)
        } catch (_: Exception) {
        }
        try {
            unregisterReceiver(notifStatusReceiver)
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val targetUrl = handleIncomingIntent(
            intent = intent,
            isColdStart = false,
            restoredFromSavedState = false
        )
        if (targetUrl != null) {
            loadWebViewUrl(targetUrl)
        }
    }

    private fun loadWebViewUrl(url: String) {
        if (!::webView.isInitialized || isDestroyed || isFinishing) return
        cancelPendingNotificationPoll()
        val liveUrl = webView.url
        val sameDocHashChange = NotificationDeepLinkController.isSameDocumentFragmentChange(liveUrl, url)
        if (!sameDocHashChange) {
            notificationDeepLinkController.beginNavigation(url)
            isWebViewLoading = true
            currentLoadingUrl = url
        }
        webView.loadUrl(url)
    }

    private fun isNotificationDeepLinkIntent(intent: Intent?): Boolean {
        if (intent == null) return false
        return intent.action == NotificationHelper.ACTION_OPEN_NOTIFICATION_DEEPLINK
    }

    private fun consumeAndStripNotificationIntentExtras(intent: Intent) {
        intent.removeExtra(NotificationHelper.EXTRA_NOTIFICATION_TARGET)
        intent.removeExtra(NotificationHelper.EXTRA_NOTIFICATION_EVENT_ID)
        intent.removeExtra(NotificationHelper.EXTRA_NOTIFICATION_TOKEN)
        intent.removeExtra(NotificationHelper.EXTRA_NOTIFICATION_MAC)
        if (intent.action == NotificationHelper.ACTION_OPEN_NOTIFICATION_DEEPLINK) {
            intent.action = null
            intent.data = null
        }
        setIntent(intent)
    }

    private fun tryDispatchPendingNotificationTarget(pageFinishedUrl: String?) {
        if (!::webView.isInitialized || isDestroyed || isFinishing) return
        cancelPendingNotificationPoll()
        val ticket = notificationDeepLinkController.prepareJsDispatch(
            liveWebViewUrl = webView.url,
            pageFinishedUrl = pageFinishedUrl,
            isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) }
        ) ?: return
        val target = ticket.target
        if (target.kind == NotificationTargetKind.ARTIFACT) {
            notificationDeepLinkController.clearPending()
            openThemedCustomTab(target.canonicalUrl)
            return
        }
        if (!OriginGuard.isAllowedWebViewNavigationUrl(target.canonicalUrl)) {
            notificationDeepLinkController.clearPending()
            return
        }
        val script = NotificationDeepLinkDispatcher.buildDispatchScript(
            dispatchId = ticket.dispatchId,
            canonicalPath = target.canonicalPath,
            expectedDocToken = ticket.expectedDocToken,
            confirmColdStartTarget = ticket.confirmRouterOnly
        )
        armNotificationTicketWatchdog(ticket)
        webView.evaluateJavascript(script) { rawResult ->
            handleNotificationJsDispatchEval(ticket, rawResult)
        }
    }

    private fun scheduleNotificationDispatchPoll(ticket: PendingJsDispatch, delayMs: Long) {
        pendingNotifPollRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingNotifPollRunnable = null
        if (isDestroyed || isFinishing || !::webView.isInitialized) return
        armNotificationTicketWatchdog(ticket)
        val boundedDelayMs = delayMs.coerceAtLeast(1L)
        val runnable = Runnable {
            pendingNotifPollRunnable = null
            if (isDestroyed || isFinishing || !::webView.isInitialized) return@Runnable
            val expiredOutcome = notificationDeepLinkController.checkActiveTicketDeadline(ticket)
            if (expiredOutcome != null) {
                cancelPendingNotificationPoll()
                applyNotificationJsCallbackOutcome(expiredOutcome)
                return@Runnable
            }
            val liveUrl = webView.url
            if (!isTrustedFamilyHubUiUrl(liveUrl)) {
                cancelPendingNotificationPoll()
                notificationDeepLinkController.onJsDispatchResult(
                    ticket = ticket,
                    status = NotificationJsDispatchStatus.STALE,
                    liveWebViewUrl = liveUrl,
                    isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) }
                )
                return@Runnable
            }
            val pollScript = NotificationDeepLinkDispatcher.buildPollDispatchScript(
                dispatchId = ticket.dispatchId,
                canonicalPath = ticket.target.canonicalPath,
                expectedDocToken = ticket.expectedDocToken,
                confirmColdStartTarget = ticket.confirmRouterOnly
            )
            webView.evaluateJavascript(pollScript) { rawResult ->
                handleNotificationJsDispatchEval(ticket, rawResult)
            }
        }
        pendingNotifPollRunnable = runnable
        mainHandler.postDelayed(runnable, boundedDelayMs)
    }

    private fun handleNotificationJsDispatchEval(
        ticket: PendingJsDispatch,
        rawResult: String?
    ) {
        if (isDestroyed || isFinishing || !::webView.isInitialized) return
        val status = NotificationDeepLinkDispatcher.parseJsDispatchResult(rawResult)
        val outcome = notificationDeepLinkController.onJsDispatchResult(
            ticket = ticket,
            status = status,
            liveWebViewUrl = webView.url,
            isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) }
        )
        if (outcome.action == NotificationJsCallbackAction.CONTINUE_POLLING) {
            scheduleNotificationDispatchPoll(ticket, outcome.pollDelayMs)
            return
        }
        cancelPendingNotificationPoll()
        applyNotificationJsCallbackOutcome(outcome)
    }

    private fun applyNotificationJsCallbackOutcome(outcome: NotificationJsCallbackOutcome) {
        when (outcome.action) {
            NotificationJsCallbackAction.FALLBACK_LOAD_URL -> {
                val dest = outcome.target?.canonicalUrl ?: return
                if (OriginGuard.isAllowedWebViewNavigationUrl(dest)) {
                    loadWebViewUrl(dest)
                }
            }
            NotificationJsCallbackAction.DEFER_UNAUTHENTICATED,
            NotificationJsCallbackAction.COMPLETED,
            NotificationJsCallbackAction.DISCARD_STALE,
            NotificationJsCallbackAction.KEEP_PENDING_ON_REJECTED,
            NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR,
            NotificationJsCallbackAction.CONTINUE_POLLING -> {
                // Handled cleanly inside NotificationDeepLinkController
            }
        }
    }

    private fun handleNotificationIntent(
        intent: Intent,
        isColdStart: Boolean,
        restoredFromSavedState: Boolean
    ): String? {
        val action = intent.action
        val rawTarget = intent.getStringExtra(NotificationHelper.EXTRA_NOTIFICATION_TARGET)
        val eventId = intent.getLongExtra(NotificationHelper.EXTRA_NOTIFICATION_EVENT_ID, 0L)
        val token = intent.getStringExtra(NotificationHelper.EXTRA_NOTIFICATION_TOKEN)
        val providedMac = intent.getStringExtra(NotificationHelper.EXTRA_NOTIFICATION_MAC)
        consumeAndStripNotificationIntentExtras(intent)

        val hmacKey = NotificationPrefs.getOrCreateDeepLinkHmacKey(this)

        if (isColdStart) {
            val decision = notificationDeepLinkController.onColdStartSignedNotificationIntent(
                hmacKey = hmacKey,
                action = action,
                rawTarget = rawTarget,
                explicitToken = token,
                eventId = eventId,
                providedMacHex = providedMac,
                restoredFromSavedState = restoredFromSavedState
            )
            return when (decision.action) {
                NotificationDispatchActionType.OPEN_CUSTOM_TAB -> {
                    decision.target?.let { openThemedCustomTab(it.canonicalUrl) }
                    null
                }
                NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_TARGET -> decision.loadUrl ?: BASE_URL
                NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_BASE -> BASE_URL
                NotificationDispatchActionType.QUEUE_PENDING_WAIT_FOR_PAGE,
                NotificationDispatchActionType.DISPATCH_TO_WEBVIEW,
                NotificationDispatchActionType.NONE -> null
            }
        }

        val liveUrl = if (::webView.isInitialized) webView.url else null
        val decision = notificationDeepLinkController.onWarmStartSignedNotificationIntent(
            hmacKey = hmacKey,
            action = action,
            rawTarget = rawTarget,
            explicitToken = token,
            eventId = eventId,
            providedMacHex = providedMac,
            liveWebViewUrl = liveUrl,
            webViewLoading = isWebViewLoading,
            loadingUrl = currentLoadingUrl,
            isTrustedUiUrl = { isTrustedFamilyHubUiUrl(it) },
            isAllowedNavUrl = { OriginGuard.isAllowedWebViewNavigationUrl(it) }
        )
        return when (decision.action) {
            NotificationDispatchActionType.OPEN_CUSTOM_TAB -> {
                decision.target?.let { openThemedCustomTab(it.canonicalUrl) }
                null
            }
            NotificationDispatchActionType.DISPATCH_TO_WEBVIEW -> {
                tryDispatchPendingNotificationTarget(pageFinishedUrl = null)
                null
            }
            NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_TARGET -> decision.loadUrl ?: BASE_URL
            NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_BASE -> BASE_URL
            NotificationDispatchActionType.QUEUE_PENDING_WAIT_FOR_PAGE,
            NotificationDispatchActionType.NONE -> null
        }
    }

    private fun handleIncomingIntent(
        intent: Intent?,
        isColdStart: Boolean,
        restoredFromSavedState: Boolean
    ): String? {
        if (intent == null) return null
        if (isNotificationDeepLinkIntent(intent)) {
            return handleNotificationIntent(intent, isColdStart, restoredFromSavedState)
        }
        when (intent.action) {
            Intent.ACTION_VIEW -> {
                val uri = intent.data ?: return null
                return resolveDeepLinkUrl(uri)
            }
            Intent.ACTION_SEND -> {
                val uri = extractSingleUri(intent)
                if (uri != null) {
                    ingestSharedUris(listOf(uri))
                }
                return null
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val uris = extractMultipleUris(intent)
                if (uris.isNotEmpty()) {
                    ingestSharedUris(uris)
                }
                return null
            }
        }
        return null
    }

    @Suppress("DEPRECATION")
    private fun extractSingleUri(intent: Intent): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
    }

    @Suppress("DEPRECATION")
    private fun extractMultipleUris(intent: Intent): List<Uri> {
        val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
        }
        return list?.filterNotNull() ?: emptyList()
    }

    private fun resolveDeepLinkUrl(uri: Uri): String? {
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme == BuildConfig.MOBILE_URL_SCHEME) {
            return when (uri.host?.lowercase(Locale.ROOT)) {
                "auth-callback" -> {
                    val code = uri.getQueryParameter("code")
                    if (code.isNullOrBlank()) {
                        cancelPendingNotificationPoll()
                        notificationDeepLinkController.onMobileOAuthCancelled()
                        NotificationPrefs.clearDeferredOAuthDeepLink(this)
                        return BASE_URL
                    }
                    notificationDeepLinkController.onMobileOAuthCallbackReceived()
                    "$BASE_URL/api/family/mobile/exchange?code=${Uri.encode(code)}"
                }
                "share" -> {
                    notificationDeepLinkController.onExplicitNonNotificationNavigation()
                    val id = uri.lastPathSegment ?: return BASE_URL
                    "$BASE_URL/s/${Uri.encode(id)}"
                }
                else -> BASE_URL
            }
        }
        val raw = uri.toString()
        if (OriginGuard.isAllowedWebViewNavigationUrl(raw)) {
            if (!NotificationDeepLinkController.isAuthOrOAuthUrl(raw)) {
                notificationDeepLinkController.onExplicitNonNotificationNavigation()
            }
            return raw
        }
        // Hosted artifacts (/a/*) and other non-UI paths on BASE_HOST must NEVER load inside the privileged WebView;
        // open them outside the WebView in Chrome Custom Tabs instead (e.g. when tapping an artifact notification).
        if (isTrustedBaseOrigin(raw)) {
            openThemedCustomTab(raw)
        }
        return null
    }

    private fun handleDeepLink(uri: Uri) {
        val url = resolveDeepLinkUrl(uri)
        if (url != null) {
            loadWebViewUrl(url)
        }
    }

    private fun emitUpdateProgress(percent: Int, status: String, error: String = "", downloading: Boolean = apkUpdateCoordinator.isDownloadingOrPending()) {
        val payload = JSONObject().apply {
            put("percent", percent)
            put("status", status)
            put("error", error)
            put("downloading", downloading)
        }.toString()
        runOnUiThread {
            if (::webView.isInitialized && isTrustedFamilyHubUiUrl(webView.url)) {
                webView.evaluateJavascript(
                    "window.__onAppUpdateProgress__ && window.__onAppUpdateProgress__($payload)",
                    null
                )
            }
        }
    }

    private fun extractSigningCertDigests(pkgInfo: PackageInfo): Set<String> {
        val sigs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val si = pkgInfo.signingInfo
            if (si != null) {
                if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory
            } else {
                null
            }
        } else {
            @Suppress("DEPRECATION")
            pkgInfo.signatures
        }
        if (sigs == null || sigs.isEmpty()) return emptySet()
        val md = MessageDigest.getInstance("SHA-256")
        return sigs.map { sig ->
            md.reset()
            md.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    private fun getInstalledSigningCertDigests(pm: PackageManager): Set<String> {
        val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(
                packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong())
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
        }
        return extractSigningCertDigests(pkgInfo)
    }

    private fun verifyDownloadedApkSignature(apkFile: File): Boolean {
        return try {
            val pm = packageManager
            val installedDigests = getInstalledSigningCertDigests(pm)
            if (installedDigests.isEmpty()) return false

            val archiveInfo: PackageInfo? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageArchiveInfo(
                    apkFile.absolutePath,
                    PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong())
                )
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                @Suppress("DEPRECATION")
                pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNATURES)
            }
            if (archiveInfo == null) return false

            val archiveDigests = extractSigningCertDigests(archiveInfo)
            ApkSignatureVerifier.matchesInstalledSigner(
                expectedPackageName = packageName,
                installedCertDigests = installedDigests,
                archivePackageName = archiveInfo.packageName,
                archiveCertDigests = archiveDigests
            )
        } catch (_: Exception) {
            false
        }
    }

    private fun launchApkInstaller(artifact: VerifiedApkArtifact) {
        try {
            apkInstallFlowController.launchOrRequestPermission(artifact)
        } catch (e: Exception) {
            apkUpdateCoordinator.clearPendingPermission(artifact)
            emitUpdateProgress(0, "安装失败", e.message ?: "拉起系统安装器失败", downloading = false)
            Toast.makeText(this, "拉起系统安装器失败：${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun startInAppApkUpdate(rawPath: String, fileName: String, expectedSha256: String?) {
        val initialUrl = ApkUpdateUrlValidator.validateInitialRelativePath(rawPath)
        if (initialUrl == null) {
            emitUpdateProgress(0, "下载失败", "非法的更新下载地址", downloading = false)
            return
        }
        val cleanExpectedSha = expectedSha256?.trim()?.lowercase(Locale.ROOT) ?: ""
        if (!SHA256_HEX_RE.matches(cleanExpectedSha)) {
            emitUpdateProgress(0, "下载失败", "缺少有效的安装包 SHA-256 校验值", downloading = false)
            return
        }

        val attempt = apkUpdateCoordinator.tryBeginAttempt(fileName, cleanExpectedSha) ?: return
        val baseCookie = CookieManager.getInstance().getCookie(BASE_URL)
        emitUpdateProgress(0, "正在连接下载服务器…", downloading = true)

        ioExecutor.execute {
            try {
                val actualSha256 = ApkDownloadClient.downloadWithStrictHopValidation(
                    initialUrl = initialUrl,
                    outFile = attempt.tempFile,
                    cookie = baseCookie,
                    userAgent = "FamilyHubAndroid/${BuildConfig.VERSION_NAME}",
                    expectedHost = BASE_HOST,
                    requireHttps = true
                ) { pct, msg ->
                    emitUpdateProgress(pct, msg, downloading = true)
                }

                if (!actualSha256.equals(cleanExpectedSha, ignoreCase = true)) {
                    throw SecurityException("安装包 SHA-256 校验不匹配，已拒绝安装")
                }

                emitUpdateProgress(99, "正在验证安装包签名…", downloading = true)
                if (!verifyDownloadedApkSignature(attempt.tempFile)) {
                    throw SecurityException("安装包签名或包名与当前应用不一致，已拒绝安装")
                }

                // Atomically promote verified bytes into a unique immutable per-attempt file
                val artifact = apkUpdateCoordinator.promoteVerified(attempt, actualSha256)
                runOnUiThread {
                    launchApkInstaller(artifact)
                }
            } catch (e: Exception) {
                apkUpdateCoordinator.abortAttempt(attempt)
                emitUpdateProgress(0, "下载失败", e.message ?: "网络异常", downloading = false)
                runOnUiThread {
                    Toast.makeText(this, "更新下载失败：${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun openThemedCustomTab(url: String): Boolean {
        val uri = try {
            Uri.parse(url)
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开外部链接：链接格式无效", Toast.LENGTH_SHORT).show()
            return false
        }
        val colorParams = CustomTabColorSchemeParams.Builder()
            .setToolbarColor(Color.parseColor("#FAF8F4"))
            .build()
        val tabsIntent = CustomTabsIntent.Builder()
            .setDefaultColorSchemeParams(colorParams)
            .setShowTitle(true)
            .build()
        try {
            tabsIntent.launchUrl(this, uri)
            return true
        } catch (_: ActivityNotFoundException) {
            // Fall through to ACTION_VIEW fallback
        } catch (_: SecurityException) {
            // Fall through to ACTION_VIEW fallback
        } catch (_: Exception) {
            // Fall through to ACTION_VIEW fallback
        }
        return try {
            val viewIntent = Intent(Intent.ACTION_VIEW, uri).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            startActivity(viewIntent)
            true
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "未找到可用的浏览器应用，无法打开该页面", Toast.LENGTH_LONG).show()
            false
        } catch (_: SecurityException) {
            Toast.makeText(this, "无法拉起系统浏览器打开该页面", Toast.LENGTH_LONG).show()
            false
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开外部浏览器，请检查系统浏览器设置", Toast.LENGTH_LONG).show()
            false
        }
    }

    private fun openCustomTabOAuth(provider: String) {
        cancelPendingNotificationPoll()
        notificationDeepLinkController.onMobileOAuthStarted()
        val url = "$BASE_URL/api/family/mobile/auth-start?provider=${Uri.encode(provider)}"
        val launched = openThemedCustomTab(url)
        if (!launched) {
            cancelPendingNotificationPoll()
            notificationDeepLinkController.onMobileOAuthCancelled()
            NotificationPrefs.clearDeferredOAuthDeepLink(this)
        }
    }

    private fun requestMediaPermissionsNative() {
        val perms = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VIDEO
            )
        } else {
            arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        photoPermissionLauncher.launch(perms)
    }

    private fun extractUtf8Filename(url: String, contentDisposition: String?, mimetype: String?): String {
        if (!contentDisposition.isNullOrBlank()) {
            val utf8Match = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(contentDisposition)
            if (utf8Match != null) {
                try {
                    return URLDecoder.decode(utf8Match.groupValues[1].trim(), "UTF-8")
                } catch (_: Exception) {
                }
            }
            val stdMatch = Regex("filename=\"?([^\";]+)\"?", RegexOption.IGNORE_CASE).find(contentDisposition)
            if (stdMatch != null) {
                return stdMatch.groupValues[1].trim()
            }
        }
        return URLUtil.guessFileName(url, contentDisposition, mimetype)
    }

    private fun startNativeDownload(
        url: String,
        userAgent: String,
        contentDisposition: String?,
        mimetype: String?
    ) {
        try {
            val fileName = extractUtf8Filename(url, contentDisposition, mimetype)
            val cookie = if (isTrustedBaseOrigin(url)) CookieManager.getInstance().getCookie(BASE_URL) else null
            val req = DownloadManager.Request(Uri.parse(url)).apply {
                if (!cookie.isNullOrEmpty()) addRequestHeader("Cookie", cookie)
                addRequestHeader("User-Agent", userAgent)
                setTitle(fileName)
                setDescription("Mikan Hub 正在下载")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                if (!mimetype.isNullOrBlank()) setMimeType(mimetype)
            }
            val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            dm.enqueue(req)
            Toast.makeText(this, "开始下载：$fileName", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Toast.makeText(this, "下载启动失败：${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun queryDisplayName(uri: Uri, fallback: String): String {
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) {
                        val n = c.getString(idx)
                        if (!n.isNullOrBlank()) return n
                    }
                }
            }
        } catch (_: Exception) {
        }
        return fallback
    }

    private fun ingestSharedUris(uris: List<Uri>) {
        ioExecutor.execute {
            val dir = File(cacheDir, "pending_shares")
            dir.mkdirs()
            val collected = mutableListOf<SharedFileItem>()
            uris.forEachIndexed { idx, uri ->
                try {
                    val mime = contentResolver.getType(uri) ?: "application/octet-stream"
                    val name = queryDisplayName(uri, "shared_${System.currentTimeMillis()}_$idx")
                    val outFile = File(dir, "${System.currentTimeMillis()}_$idx.bin")
                    contentResolver.openInputStream(uri)?.use { input ->
                        FileOutputStream(outFile).use { output ->
                            input.copyTo(output, bufferSize = 65536)
                        }
                    }
                    if (outFile.exists()) {
                        collected.add(SharedFileItem(outFile, name, mime, outFile.length()))
                    }
                } catch (_: Exception) {
                }
            }
            if (collected.isNotEmpty()) {
                pendingShareQueue.enqueue(collected)
                runOnUiThread {
                    if (::webView.isInitialized && isTrustedFamilyHubUiUrl(webView.url)) {
                        webView.evaluateJavascript(
                            "window.__onAndroidShareReceived__ && window.__onAndroidShareReceived__()",
                            null
                        )
                    }
                }
            }
        }
    }
}
