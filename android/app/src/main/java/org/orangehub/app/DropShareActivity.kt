package org.orangehub.app

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Toast
import java.util.concurrent.Executors

/**
 * 系统分享 →「Orange Hub 瞬传」：不启动 WebView 主界面，直接弹原生底部半屏选设备面板（DropSheetView）。
 * 分组展示「上次发送 / 我的设备 / 家人设备 / 家人」，点一下即直传 /api/drop/items，Toast 反馈进度与结果；
 * 未登录时引导打开 App 登录。
 *
 * 也是剪贴板 / 选字入口（DropClipActivity）的基类：两者共用同一套登录态检查、设备列表、发送循环与提示，
 * 子类只替换「读取内容」与「发送前后」的几个钩子。
 */
open class DropShareActivity : Activity() {

    protected val io = Executors.newSingleThreadExecutor()
    protected lateinit var sheet: DropSheetView
    protected var batch: DropShareBatch = DropShareBatch(emptyList(), emptyList())
    protected var sending = false

    /** 上一次发送里可重试的部分（只含暂时性失败的条目），「重试」只重发这些。 */
    private var retryRow: DropTargetRow? = null
    private var retryItems: List<DropShareItem> = emptyList()

    /** 敏感剪贴板：进度与失败提示不写文件名。 */
    protected open val maskItemLabels: Boolean get() = false

    /** 真实网络与本地状态；DropSendFlow 只依赖这个接口，便于单测。 */
    private val gateway = object : DropGateway {
        override fun hasSession() = DropApi.hasSession()
        override fun localDeviceId() = DropPrefs.deviceId(this@DropShareActivity)
        override fun isRemovedRemotely() = DropPrefs.isRemovedRemotely(this@DropShareActivity)
        override fun ensureRegistered(force: Boolean) = DropDeviceRegistrar.ensureRegistered(this@DropShareActivity, force)
        override fun directory(deviceId: String) = DropApi.devices(deviceId)
        override fun lastTargetKey() = DropPrefs.lastTarget(this@DropShareActivity)
        override fun lastTargetOwner() = DropPrefs.lastTargetOwner(this@DropShareActivity)
        override fun currentUserId() = DropPrefs.userId(this@DropShareActivity)
        override fun saveLastTarget(key: String, ownerId: String) = DropPrefs.setLastTarget(this@DropShareActivity, key, ownerId)
        override fun sendText(fromDeviceId: String, target: DropTarget, text: String) {
            DropApi.sendText(fromDeviceId, target, text)
        }

        override fun sendFile(fromDeviceId: String, target: DropTarget, stream: SharedStream, onProgress: (Long) -> Unit) {
            // 打开失败的异常消息里可能带路径 / URI：统一换成不含细节的 DropReadException
            val input = try {
                contentResolver.openInputStream(Uri.parse(stream.uri))
            } catch (e: Exception) {
                throw DropReadException(e)
            } ?: throw DropReadException()
            input.use { DropApi.sendFile(fromDeviceId, target, it, stream.displayName, stream.mimeType, stream.size, onProgress) }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        sheet = DropSheetView(
            this,
            onDismiss = { finish() },
            onPick = { send(it) },
            onLogin = {
                startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                finish()
            },
            onRetry = { onRetryRequested() }
        )
        window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = sheet.sheetColor
        setContentView(sheet)
        sheet.animateIn()
        onSheetReady()
    }

    /** 面板已显示：分享入口直接解析 Intent 并拉设备列表。 */
    protected open fun onSheetReady() {
        batch = DropShareParser.parse(readShareInput(intent))
        if (batch.isEmpty) {
            val why = batch.rejected.firstOrNull()?.let { "「${it.name}」${it.reason}" } ?: "没有可发送的内容"
            Toast.makeText(this, why, Toast.LENGTH_LONG).show()
            finish()
            return
        }
        sheet.setSummary(DropShareParser.summary(batch))
        if (batch.rejected.isNotEmpty()) {
            Toast.makeText(this, "已跳过 ${batch.rejected.size} 项：" + batch.rejected.joinToString("、") { "${it.name}（${it.reason}）" }, Toast.LENGTH_LONG).show()
        }
        sheet.showLoading("正在获取设备…")
        loadTargets()
    }

    /** 出错面板上的「重试」：有可重试的发送就只重发那几项，否则重新拉设备列表。 */
    protected open fun onRetryRequested() {
        val row = retryRow
        val items = retryItems
        retryRow = null
        retryItems = emptyList()
        if (row != null && items.isNotEmpty()) {
            send(row, items)
            return
        }
        reloadTargets()
    }

    protected open fun reloadTargets() {
        sheet.showLoading("正在获取设备…")
        loadTargets()
    }

    protected open fun showLoginPrompt() = sheet.showLoginRequired()

    /**
     * 一项都没发出去时留在面板里：登录失效给登录引导；有暂时性失败给「重试」（只重发那几项）；
     * 全是确定性失败（如 413）只给「关闭」。
     */
    protected fun showSendFailure(row: DropTargetRow, outcome: DropSendOutcome) {
        val msg = DropSendSummary.message(row.title, outcome.sent, outcome.failures, outcome.notSentAfterAuthLoss, getString(R.string.app_name))
        when {
            outcome.notSentAfterAuthLoss > 0 -> {
                if (outcome.sent > 0) Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                showLoginPrompt()
            }
            outcome.retryable -> {
                retryRow = row
                retryItems = outcome.retryItems
                val partial = outcome.retryItems.size < outcome.failures.size
                val hint = if (partial) "点「重试」只重发其中 ${outcome.retryItems.size} 项暂时失败的内容，其余重发也不会成功。" else "内容还在，点「重试」再发一次。"
                sheet.showError("$msg\n$hint")
            }
            else -> sheet.showFailure(msg)
        }
    }

    protected open fun onTargetsLoaded(sections: List<DropSection>) = sheet.showTargets(sections)

    protected open fun onLoginRequired() = sheet.showLoginRequired()

    protected open fun onTargetsError(message: String) = sheet.showError(message)

    /** 一批发送结束：默认 Toast 汇总后关闭面板回到原应用。 */
    protected open fun onSendFinished(row: DropTargetRow, outcome: DropSendOutcome) {
        // 登记本机就失败了（登录失效 / 服务暂不可用 / 网络）：留在面板里给登录引导或重试，不直接 Toast 关闭
        if (outcome.registrationFailed) {
            showSendFailure(row, outcome)
            return
        }
        val msg = DropSendSummary.message(row.title, outcome.sent, outcome.failures, outcome.notSentAfterAuthLoss, getString(R.string.app_name))
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
        finish()
    }

    override fun onDestroy() {
        io.shutdownNow()
        super.onDestroy()
    }

    protected val isGone: Boolean get() = isFinishing || isDestroyed

    /** 后台任务统一入口：Activity 已结束或线程池已关闭时不提交（RejectedExecutionException 不外抛）。 */
    protected fun submitIo(task: () -> Unit): Boolean {
        if (isDestroyed) return false
        return DropIo.submit(io, task)
    }

    /** 回到主线程执行；面板已关闭则丢弃，避免对已销毁的 Activity 改界面。 */
    protected fun onUi(block: () -> Unit) = runOnUiThread { if (!isGone) block() }

    @Deprecated("Back closes the sheet unless an upload is in progress")
    override fun onBackPressed() {
        if (sending) {
            Toast.makeText(this, "正在发送，请稍候", Toast.LENGTH_SHORT).show()
            return
        }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    // ---------- 读取分享内容 ----------
    @Suppress("DEPRECATION")
    private fun readShareInput(intent: Intent?): ShareInput {
        if (intent == null) return ShareInput(null, null, emptyList(), null, emptyList())
        val uris = LinkedHashSet<Uri>()
        if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            val list: List<Uri>? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
            list?.filterNotNull()?.let { uris.addAll(it) }
        } else {
            val one: Uri? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else intent.getParcelableExtra(Intent.EXTRA_STREAM)
            one?.let { uris.add(it) }
        }
        intent.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { uris.add(it) }
        }
        val texts = ArrayList<String>()
        intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT)?.forEach { it?.toString()?.let(texts::add) }
        if (texts.isEmpty()) intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.let(texts::add)
        // 只接受其他应用通过 content:// 授权的内容；拒绝 file:// 与本应用自己的 FileProvider，防止借分享读走 App 私有文件
        val ownProvider = "$packageName.fileprovider"
        val streams = uris.filter { it.scheme == "content" && it.authority != ownProvider }.mapIndexed { idx, uri -> describe(uri, idx) }
        return ShareInput(intent.action, intent.type, texts, intent.getStringExtra(Intent.EXTRA_SUBJECT), streams)
    }

    private fun describe(uri: Uri, idx: Int): SharedStream {
        var name: String? = null
        var size: Long? = null
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val n = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val s = c.getColumnIndex(OpenableColumns.SIZE)
                    if (n >= 0 && !c.isNull(n)) name = c.getString(n)
                    if (s >= 0 && !c.isNull(s)) size = c.getLong(s)
                }
            }
        } catch (_: Exception) {
        }
        val mime = try {
            contentResolver.getType(uri)
        } catch (_: Exception) {
            null
        } ?: "application/octet-stream"
        val fallback = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "shared_${idx + 1}"
        return SharedStream(uri.toString(), name?.takeIf { it.isNotBlank() } ?: fallback, mime, size)
    }

    // ---------- 网络 ----------
    /** 只读加载设备列表（GET），不登记本机；登记推迟到用户点了发送目标之后。 */
    protected fun loadTargets() {
        submitIo {
            when (val r = DropSendFlow.loadTargets(gateway)) {
                is DropLoadResult.Ready -> onUi { onTargetsLoaded(r.sections) }
                DropLoadResult.LoginRequired -> onUi { onLoginRequired() }
                is DropLoadResult.Failed -> onUi { onTargetsError(r.message) }
            }
        }
    }

    protected fun send(row: DropTargetRow, items: List<DropShareItem> = batch.items) {
        if (sending) return
        val total = items.size
        sending = true
        sheet.busy = true
        sheet.showLoading("正在发送到「${row.title}」…", progress = true)
        Toast.makeText(this, "开始发送 $total 项到「${row.title}」", Toast.LENGTH_SHORT).show()
        val submitted = submitIo {
            val outcome = DropSendFlow.send(
                gateway, row, items, maskItemLabels,
                onItem = { idx, label -> onUi { sheet.updateProgress("正在发送 ${idx + 1}/$total：$label", idx, total, 0f) } },
                onProgress = { idx, label, frac, pct -> onUi { sheet.updateProgress("正在发送 ${idx + 1}/$total：$label · $pct%", idx, total, frac) } }
            )
            onUi {
                sending = false
                sheet.busy = false
                onSendFinished(row, outcome)
            }
        }
        if (!submitted) {
            sending = false
            sheet.busy = false
        }
    }
}
