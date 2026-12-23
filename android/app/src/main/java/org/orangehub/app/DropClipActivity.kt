package org.orangehub.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.widget.Toast

/**
 * 「小橘传书」剪贴板与选字入口：下拉磁贴、桌面 / 三星侧屏快捷方式（ACTION_DROP_CLIPBOARD）与系统选字浮窗
 * （ACTION_PROCESS_TEXT）共用这一个透明轻量 Activity，发送通道、登录态、设备列表与提示全部沿用 DropShareActivity。
 *
 * Android 10+ 只允许拥有输入焦点的前台应用读剪贴板，所以必须等 onWindowFocusChanged(true) 之后再读 primaryClip；
 * 延迟重试与自动关闭都绑定焦点与生命周期，失焦 / 销毁后绝不再读剪贴板或向已关闭的线程池提交任务。
 * 发送前一律先展示预览并等用户点「发送」，防止把刚复制的密码 / 验证码误发出去；选字入口只读不回写原应用文字。
 * 预览阶段只读加载设备列表，点「取消」不会留下重新登记本机等任何副作用。
 */
class DropClipActivity : DropShareActivity() {

    private enum class Phase { READING, PREVIEW, TARGETS, DONE }

    private sealed class Targets {
        object Loading : Targets()
        data class Ready(val sections: List<DropSection>) : Targets()
        object LoginRequired : Targets()
        data class Failed(val message: String) : Targets()
    }

    private var entry: DropClipEntry? = null
    private var phase = Phase.READING
    private var targets: Targets = Targets.Loading
    private var preview: DropClipPreview? = null
    private var failedRow: DropTargetRow? = null

    private val viewScheduler = object : DropScheduler {
        override fun post(task: Runnable, delayMs: Long) {
            sheet.postDelayed(task, delayMs)
        }

        override fun cancel(task: Runnable) {
            sheet.removeCallbacks(task)
        }
    }

    /** 焦点驱动的剪贴板读取（含一次 250 ms 重试）；失焦撤销重试、回焦续读，销毁时撤销。 */
    private val clipRead = DropFocusRetry(viewScheduler, canRead = { canTouchClipboard() }, read = { attempt -> readClipboard(attempt) })

    /** 发送成功后 900 ms 自动关闭；销毁时撤销。 */
    private val closeRunnable = Runnable { if (!isGone) finish() }

    override val maskItemLabels: Boolean get() = preview?.sensitive == true

    private fun canTouchClipboard(): Boolean = hasWindowFocus() && !isFinishing && !isDestroyed

    override fun onSheetReady() {
        entry = DropClipEntries.entryFor(intent?.action)
        when (entry) {
            // 只读取选中文字；从不 setResult 回传 EXTRA_PROCESS_TEXT，原应用里的文字保持不变（无论 readOnly 与否）
            DropClipEntry.PROCESS_TEXT -> show(DropClipParser.fromProcessText(intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)))
            DropClipEntry.CLIPBOARD -> {
                sheet.setSummary("剪贴板")
                sheet.showLoading("正在读取剪贴板…")
                // 真正读取放在 onWindowFocusChanged(true)：此前读到的可能是 null（系统拒绝后台读剪贴板）
            }
            null -> {
                Toast.makeText(this, "不支持的打开方式", Toast.LENGTH_SHORT).show()
                finish()
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (entry == DropClipEntry.CLIPBOARD) clipRead.onFocusChanged(hasFocus)
    }

    override fun onDestroy() {
        clipRead.cancel()
        sheet.removeCallbacks(closeRunnable)
        super.onDestroy()
    }

    /** 主线程上读 ClipData（必须有焦点）；返回 false 表示剪贴板非空却读到 null，需要稍后重试。 */
    private fun readClipboard(attempt: Int): Boolean {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val clip = try {
            cm?.primaryClip
        } catch (_: SecurityException) {
            show(DropClipResult.Unsupported("系统没有允许读取剪贴板。请回到前台后再点一次「${DropBrand.NAME}」。"))
            return true
        }
        // 个别机型（含部分 One UI）焦点到达与剪贴板授权有几十毫秒错位：剪贴板非空却读到 null 时稍等再读一次
        if (clip == null && attempt < DropFocusRetry.RETRIES && cm?.hasPrimaryClip() == true) return false
        if (clip == null) {
            show(DropClipParser.fromClipboard(null, ownProvider()))
            return true
        }
        val raw = rawSnapshot(clip)
        // ContentResolver 查询可能很慢（第三方 Provider），放到后台线程，且最多查 MAX_CLIP_URIS 项
        submitIo {
            val described = describeUris(raw)
            val result = DropClipParser.fromClipboard(described, ownProvider())
            onUi { show(result) }
        }
        return true
    }

    private fun ownProvider() = "$packageName.fileprovider"

    /** 只取 ClipData 里现成的字段（不做任何 IO），URI 的名字 / 大小 / 类型留给 describeUris 在后台补齐。 */
    private fun rawSnapshot(clip: ClipData): ClipSnapshot {
        val desc = clip.description
        val mimes = (0 until desc.mimeTypeCount).map { desc.getMimeType(it) }
        val sensitive = desc.extras?.getBoolean(EXTRA_IS_SENSITIVE, false) == true
        val items = (0 until clip.itemCount).map { i ->
            val item = clip.getItemAt(i)
            ClipRawItem(text = item.text?.toString(), html = item.htmlText, uri = item.uri?.toString(), hasIntent = item.intent != null)
        }
        return ClipSnapshot(mimes, items, sensitive)
    }

    /** 后台线程：为前 MAX_CLIP_URIS 个他方 content:// 条目查名字、大小与类型；其余交给解析器明确提示。 */
    private fun describeUris(raw: ClipSnapshot): ClipSnapshot {
        var queried = 0
        val items = raw.items.map { item ->
            val uri = item.uri?.let(Uri::parse)
            if (uri == null || uri.scheme != "content" || uri.authority == ownProvider() || queried >= DropClipParser.MAX_CLIP_URIS) {
                return@map item
            }
            queried++
            val (name, size) = queryNameAndSize(uri)
            val mime = try {
                contentResolver.getType(uri)
            } catch (_: Exception) {
                null
            }
            item.copy(uriName = name, uriSize = size, uriMime = mime)
        }
        return raw.copy(items = items)
    }

    private fun queryNameAndSize(uri: Uri): Pair<String?, Long?> = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (!c.moveToFirst()) return@use null
            val n = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val s = c.getColumnIndex(OpenableColumns.SIZE)
            (if (n >= 0 && !c.isNull(n)) c.getString(n) else null) to (if (s >= 0 && !c.isNull(s)) c.getLong(s) else null)
        } ?: (null to null)
    } catch (_: Exception) {
        null to null
    }

    private fun show(result: DropClipResult) {
        when (result) {
            is DropClipResult.Empty -> closeWith(result.message)
            is DropClipResult.Unsupported -> closeWith(result.message)
            is DropClipResult.Ready -> {
                preview = result.preview
                batch = result.preview.batch
                phase = Phase.PREVIEW
                sheet.setSummary(result.preview.badge)
                renderPreview()
                // 用户看预览的同时只读预取设备列表（GET，不登记本机），上次目标仍有效时可一键直发
                targets = Targets.Loading
                loadTargets()
            }
        }
    }

    /** 空剪贴板 / 不支持的类型：如实提示原因后关闭，绝不空发。 */
    private fun closeWith(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        finish()
    }

    private fun lastRow(): DropTargetRow? =
        (targets as? Targets.Ready)?.sections?.firstOrNull { it.title == DropTargetGrouping.SECTION_LAST }?.rows?.firstOrNull()

    private fun renderPreview() {
        val p = preview ?: return
        val last = lastRow()
        val actions = when {
            last != null -> DropSheetView.ClipActions(
                primaryLabel = "发送到「${last.title}」",
                onPrimary = { send(last) },
                secondaryLabel = "选择其他设备",
                onSecondary = { showTargetStep() },
                onCancel = { finish() }
            )
            else -> DropSheetView.ClipActions(
                primaryLabel = "发送",
                onPrimary = { showTargetStep() },
                secondaryLabel = null,
                onSecondary = {},
                onCancel = { finish() }
            )
        }
        sheet.showClipPreview(p, actions)
    }

    private fun showTargetStep() {
        phase = Phase.TARGETS
        when (val t = targets) {
            Targets.Loading -> sheet.showLoading("正在获取设备…")
            is Targets.Ready -> sheet.showTargets(t.sections)
            Targets.LoginRequired -> showLogin()
            is Targets.Failed -> sheet.showError(t.message)
        }
    }

    private fun showLogin() = sheet.showLoginRequired("点「${DropBrand.NAME}」")

    override fun onTargetsLoaded(sections: List<DropSection>) {
        targets = Targets.Ready(sections)
        when (phase) {
            Phase.PREVIEW -> renderPreview()
            Phase.TARGETS -> sheet.showTargets(sections)
            else -> Unit
        }
    }

    override fun onLoginRequired() {
        targets = Targets.LoginRequired
        if (phase == Phase.TARGETS) showLogin()
    }

    override fun onTargetsError(message: String) {
        targets = Targets.Failed(message)
        if (phase == Phase.TARGETS) sheet.showError(message)
    }

    override fun onRetryRequested() {
        val row = failedRow
        if (row != null) {
            failedRow = null
            send(row)
            return
        }
        targets = Targets.Loading
        phase = Phase.TARGETS
        sheet.showLoading("正在获取设备…")
        loadTargets()
    }

    override fun onSendFinished(row: DropTargetRow, outcome: DropSendOutcome) {
        val msg = DropSendSummary.message(row.title, outcome.sent, outcome.failures, outcome.notSentAfterAuthLoss, getString(R.string.app_name))
        when {
            outcome.notSentAfterAuthLoss > 0 -> {
                phase = Phase.TARGETS
                targets = Targets.LoginRequired
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                showLogin()
            }
            outcome.sent == 0 && outcome.failures.isNotEmpty() && outcome.retryable -> {
                // 暂时性失败（网络 / 超时 / 5xx）：面板留着，内容不丢，点「重试」原样再发到同一目标
                phase = Phase.TARGETS
                failedRow = row
                sheet.showError("$msg\n内容还在，点「重试」再发一次。")
            }
            outcome.sent == 0 && outcome.failures.isNotEmpty() -> {
                // 确定性失败（如 413 超过服务器上限）：原样重试没有意义，只给「关闭」
                phase = Phase.TARGETS
                sheet.showFailure(msg)
            }
            outcome.failures.isNotEmpty() -> {
                // 部分成功：与分享入口一致，如实列出失败项后关闭
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                finish()
            }
            else -> {
                phase = Phase.DONE
                sheet.showDone("已发送到「${row.title}」")
                Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
                sheet.postDelayed(closeRunnable, DONE_CLOSE_DELAY_MS)
            }
        }
    }

    companion object {
        /** ClipDescription.EXTRA_IS_SENSITIVE（API 33 常量，按字符串读取以兼容 minSdk 26）。 */
        private const val EXTRA_IS_SENSITIVE = "android.content.extra.IS_SENSITIVE"
        private const val DONE_CLOSE_DELAY_MS = 900L

        fun clipboardIntent(ctx: Context): Intent =
            Intent(ctx, DropClipActivity::class.java).setAction(DropClipEntries.ACTION_DROP_CLIPBOARD)
    }
}
