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
    private var fromDeviceId = ""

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

    /** 出错面板上的「重试」：默认重新拉设备列表。 */
    protected open fun onRetryRequested() {
        sheet.showLoading("正在获取设备…")
        loadTargets()
    }

    protected open fun onTargetsLoaded(sections: List<DropSection>) = sheet.showTargets(sections)

    protected open fun onLoginRequired() = sheet.showLoginRequired()

    protected open fun onTargetsError(message: String) = sheet.showError(message)

    /** 一批发送结束：默认 Toast 汇总后关闭面板回到原应用。 */
    protected open fun onSendFinished(row: DropTargetRow, sent: Int, failures: List<String>, notSentAfterAuthLoss: Int) {
        val msg = DropSendSummary.message(row.title, sent, failures, notSentAfterAuthLoss, getString(R.string.app_name))
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
        finish()
    }

    override fun onDestroy() {
        io.shutdownNow()
        super.onDestroy()
    }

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
    protected fun loadTargets() {
        io.execute {
            try {
                if (!DropApi.hasSession()) {
                    runOnUiThread { if (!isFinishing) onLoginRequired() }
                    return@execute
                }
                // 用户主动发送：即使之前在别处被移除，也重新登记本机
                val deviceId = DropDeviceRegistrar.ensureRegistered(this, force = DropPrefs.isRemovedRemotely(this))
                val dir = DropApi.devices(deviceId)
                val sections = DropTargetGrouping.build(dir, deviceId, DropPrefs.lastTarget(this))
                runOnUiThread {
                    fromDeviceId = deviceId
                    if (!isFinishing) onTargetsLoaded(sections)
                }
            } catch (e: DropHttpException) {
                runOnUiThread {
                    if (!isFinishing) {
                        if (e.status == 401) onLoginRequired() else onTargetsError(e.message ?: "加载失败")
                    }
                }
            } catch (e: Exception) {
                runOnUiThread { if (!isFinishing) onTargetsError("网络不可用，请稍后重试") }
            }
        }
    }

    protected fun send(row: DropTargetRow) {
        if (sending || fromDeviceId.isEmpty()) return
        sending = true
        sheet.busy = true
        val fromDeviceId = fromDeviceId
        DropPrefs.setLastTarget(this, row.target.key)
        val total = batch.items.size
        sheet.showLoading("正在发送到「${row.title}」…", progress = true)
        Toast.makeText(this, "开始发送 $total 项到「${row.title}」", Toast.LENGTH_SHORT).show()
        io.execute {
            var ok = 0
            var notSentAfterAuthLoss = 0
            val failures = ArrayList<String>()
            for ((idx, item) in batch.items.withIndex()) {
                val label = when (item) {
                    is DropShareItem.Text -> "文字"
                    is DropShareItem.File -> item.stream.displayName
                }
                runOnUiThread { sheet.updateProgress("正在发送 ${idx + 1}/$total：$label", idx, total, 0f) }
                try {
                    when (item) {
                        is DropShareItem.Text -> DropApi.sendText(fromDeviceId, row.target, item.text)
                        is DropShareItem.File -> {
                            val s = item.stream
                            val input = contentResolver.openInputStream(Uri.parse(s.uri)) ?: throw IllegalStateException("无法读取文件")
                            var lastPct = -1
                            input.use {
                                DropApi.sendFile(fromDeviceId, row.target, it, s.displayName, s.mimeType, s.size) { sent ->
                                    val frac = if (s.size != null && s.size > 0) (sent.toFloat() / s.size).coerceIn(0f, 1f) else 0f
                                    val pct = (frac * 100).toInt()
                                    if (pct != lastPct) {
                                        lastPct = pct
                                        runOnUiThread { sheet.updateProgress("正在发送 ${idx + 1}/$total：$label · $pct%", idx, total, frac) }
                                    }
                                }
                            }
                        }
                    }
                    ok++
                } catch (e: DropHttpException) {
                    if (e.status == 401) {
                        // 登录失效：本项与其余条目不再尝试，如实计入「因登录失效未发」（不混入先前的其他失败）
                        notSentAfterAuthLoss = total - idx
                        break
                    }
                    failures.add("$label（${e.message}）")
                } catch (e: Exception) {
                    failures.add("$label（${e.message ?: "发送失败"}）")
                }
            }
            runOnUiThread {
                sending = false
                sheet.busy = false
                onSendFinished(row, ok, failures, notSentAfterAuthLoss)
            }
        }
    }
}
