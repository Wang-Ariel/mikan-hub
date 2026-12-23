package org.orangehub.app

import java.util.Locale

/**
 * 「小橘传书」剪贴板与选字入口的纯逻辑：入口识别、磁贴启动方式、剪贴板 / 选中文字解析成待发送批次与确认预览。
 * 与 DropContract 一样不依赖 Android 运行时，便于 JVM 单测；读取 ClipData / Intent 由 DropClipActivity 负责。
 */
enum class DropClipEntry { CLIPBOARD, PROCESS_TEXT }

object DropClipEntries {
    /** 下拉磁贴与桌面 / 侧屏快捷方式共用的动作（shortcuts.xml 里写的是同一个字符串）。 */
    const val ACTION_DROP_CLIPBOARD = "org.orangehub.app.action.DROP_CLIPBOARD"
    const val ACTION_PROCESS_TEXT = "android.intent.action.PROCESS_TEXT"

    /** 只认这两个动作；其余（包括分享的 SEND）一律不处理，避免与系统分享入口串线。 */
    fun entryFor(action: String?): DropClipEntry? = when (action) {
        ACTION_DROP_CLIPBOARD -> DropClipEntry.CLIPBOARD
        ACTION_PROCESS_TEXT -> DropClipEntry.PROCESS_TEXT
        else -> null
    }
}

/**
 * 磁贴点按后拉起前台 Activity 的方式：Android 14（API 34）起必须用 startActivityAndCollapse(PendingIntent)，
 * 旧的 Intent 版本在 targetSdk 34+ 上会直接抛 UnsupportedOperationException；更早的系统只有 Intent 版本。
 */
object DropTileLaunch {
    const val PENDING_INTENT_MIN_SDK = 34

    fun usesPendingIntent(sdkInt: Int): Boolean = sdkInt >= PENDING_INTENT_MIN_SDK
}

/** 延迟任务调度（Activity 里是 View.postDelayed / removeCallbacks，单测里是假的时钟）。 */
interface DropScheduler {
    fun post(task: Runnable, delayMs: Long)
    fun cancel(task: Runnable)
}

/**
 * 剪贴板只能在拥有窗口焦点时读：首次获得焦点读一次；读到 null 但剪贴板非空时 250 ms 后重试一次。
 * 失焦时撤销尚未执行的重试（回焦再续），销毁时撤销一切；任何一次读取前都复查 canRead()（有焦点、未结束、未销毁）。
 */
class DropFocusRetry(
    private val scheduler: DropScheduler,
    private val canRead: () -> Boolean,
    /** 返回 true 表示已读完（有结果）；false 表示需要稍后再读一次。 */
    private val read: (attempt: Int) -> Boolean
) {
    private var done = false
    private var cancelled = false
    private var nextAttempt = 0
    private var pending = false
    private val retry = Runnable {
        pending = false
        attempt()
    }

    val isDone: Boolean get() = done
    val hasPendingRetry: Boolean get() = pending

    fun onFocusChanged(hasFocus: Boolean) {
        if (done || cancelled) return
        if (!hasFocus) {
            if (pending) {
                scheduler.cancel(retry)
                pending = false
            }
            return
        }
        if (!pending) attempt()
    }

    fun cancel() {
        cancelled = true
        if (pending) scheduler.cancel(retry)
        pending = false
    }

    private fun attempt() {
        if (done || cancelled || !canRead()) return
        val n = nextAttempt
        if (read(n) || n >= RETRIES) {
            done = true
            return
        }
        nextAttempt = n + 1
        pending = true
        scheduler.post(retry, RETRY_DELAY_MS)
    }

    companion object {
        const val RETRY_DELAY_MS = 250L
        const val RETRIES = 1
    }
}

/** 剪贴板里的一项原始读数（DropClipActivity 从 ClipData.Item 与 ContentResolver 填入）。 */
data class ClipRawItem(
    val text: String? = null,
    val html: String? = null,
    val uri: String? = null,
    val uriMime: String? = null,
    val uriName: String? = null,
    val uriSize: Long? = null,
    val hasIntent: Boolean = false
)

/** 整个剪贴板：描述里的 MIME 列表、条目，以及来源应用是否标记了敏感（Android 13 的 EXTRA_IS_SENSITIVE）。 */
data class ClipSnapshot(val mimeTypes: List<String>, val items: List<ClipRawItem>, val sensitive: Boolean = false)

enum class ClipKind { TEXT, LINK, HTML_TEXT, IMAGE, MIXED }

/** 发送确认面板要展示的内容：已经能直接交给发送通道的批次 + 类型 / 字数 / 预览 / 提醒。 */
data class DropClipPreview(
    val batch: DropShareBatch,
    val kind: ClipKind,
    val badge: String,
    val previewText: String,
    val notices: List<String>,
    val sensitive: Boolean
)

sealed class DropClipResult {
    data class Ready(val preview: DropClipPreview) : DropClipResult()

    /** 没有任何内容（剪贴板空 / 只有空白 / 没选中文字）。 */
    data class Empty(val message: String) : DropClipResult()

    /** 有内容但发不了，message 写明原因（类型不支持、超过 50 MB 等）。 */
    data class Unsupported(val message: String) : DropClipResult()
}

object DropClipParser {
    const val PREVIEW_CHARS = 280

    /** 一次最多查询（ContentResolver）并处理的剪贴板文件数；超出的条目明确提示，不在后台无限查询。 */
    const val MAX_CLIP_URIS = DropLimits.MAX_ITEMS_PER_SHARE
    private const val HIDDEN_NAME = "剪贴板内容"
    const val EMPTY_CLIPBOARD = "剪贴板是空的。先在微信等应用里长按文字点「复制」，再点「小橘传书」。"
    const val EMPTY_SELECTION = "没有选中文字，请先划选要发送的文字。"
    const val BLANK_CLIPBOARD = "剪贴板里只有空白字符，没有可发送的文字。"

    private val OTP_RE = Regex("^[0-9]{4,8}$")
    private val ENTITY_RE = Regex("&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});")
    private val NAMED_ENTITIES = mapOf(
        "amp" to "&", "lt" to "<", "gt" to ">", "quot" to "\"", "apos" to "'", "nbsp" to " ",
        "ensp" to " ", "emsp" to " ", "thinsp" to " ", "hellip" to "…", "mdash" to "—", "ndash" to "–",
        "lsquo" to "‘", "rsquo" to "’", "ldquo" to "“", "rdquo" to "”", "middot" to "·", "copy" to "©", "reg" to "®", "yen" to "¥"
    )

    // ---------- 文字规整 ----------

    /** 统一换行，去掉首尾空白；中间内容原样保留。 */
    fun normalize(raw: String): String = raw.replace("\r\n", "\n").replace('\r', '\n').trim()

    /** 网页 / 富文本剪贴板只给了 HTML 时，提取可读文字：去脚本样式与注释，块级标签换行，解码实体，压缩空白。 */
    fun htmlToText(html: String): String {
        var s = html
        s = s.replace(Regex("(?is)<(script|style|head|template)\\b[^>]*>.*?</\\1\\s*>"), " ")
        s = s.replace(Regex("(?s)<!--.*?-->"), " ")
        s = s.replace(Regex("(?i)<br\\s*/?>"), "\n")
        s = s.replace(Regex("(?i)</(p|div|tr|h[1-6]|blockquote|pre|section|article|ul|ol|table)\\s*>"), "\n")
        s = s.replace(Regex("(?i)<li\\b[^>]*>"), "\n")
        s = s.replace(Regex("(?s)<[^>]*>"), "")
        s = decodeEntities(s)
        return s.split('\n')
            .map { it.replace(Regex("[ \\t\\u00a0\\u3000]+"), " ").trim() }
            .joinToString("\n")
            .replace(Regex("\n{3,}"), "\n\n")
            .trim()
    }

    /** 单次扫描解码，杜绝 &amp;lt; 被二次解码成「<」。 */
    fun decodeEntities(s: String): String = ENTITY_RE.replace(s) { m ->
        val body = m.groupValues[1]
        val code = when {
            body.startsWith("#x") || body.startsWith("#X") -> body.substring(2).toIntOrNull(16)
            body.startsWith("#") -> body.substring(1).toIntOrNull()
            else -> null
        }
        when {
            code != null && code in 1..0x10FFFF && code !in 0xD800..0xDFFF -> String(Character.toChars(code))
            code != null -> "�"
            else -> NAMED_ENTITIES[body.lowercase(Locale.ROOT)] ?: m.value
        }
    }

    /** 截到不超过 max 个 UTF-16 单元（与服务端 text.length 上限一致），且不把代理对劈成两半。 */
    fun truncateUtf16(s: String, max: Int): String {
        if (s.length <= max) return s
        var end = max
        if (end > 0 && Character.isHighSurrogate(s[end - 1])) end--
        return s.substring(0, end)
    }

    fun previewOf(text: String): String {
        val t = truncateUtf16(text, PREVIEW_CHARS)
        return if (t.length < text.length) t.trimEnd() + "…" else t
    }

    private fun charCount(s: String): Int = s.codePointCount(0, s.length)

    // ---------- 入口 ----------

    /** 系统选字浮窗（ACTION_PROCESS_TEXT）：只读取选中的文字，绝不回写原应用。 */
    fun fromProcessText(text: CharSequence?): DropClipResult {
        val raw = text?.toString() ?: return DropClipResult.Empty(EMPTY_SELECTION)
        val t = normalize(raw)
        if (t.isEmpty()) return DropClipResult.Empty(EMPTY_SELECTION)
        return DropClipResult.Ready(build(listOf(TextPart(t, ClipKind.TEXT)), emptyList(), emptyList(), sensitive = false))
    }

    /**
     * 剪贴板：每一项的文字（或 HTML 提取的文字）与 content:// 图片各自处理，同一项既有文字又有 URI 时两者都发，
     * 或写明跳过原因；其它类型明确说明原因，不静默吞掉。ownProviderAuthority 是本应用 FileProvider，拒绝它以免借剪贴板
     * 把 App 私有文件发出去（与分享入口一致）。来源应用标记为敏感时，所有提示都不写出原始文件名。
     */
    fun fromClipboard(snapshot: ClipSnapshot?, ownProviderAuthority: String): DropClipResult {
        if (snapshot == null || snapshot.items.isEmpty()) return DropClipResult.Empty(EMPTY_CLIPBOARD)
        val texts = ArrayList<TextPart>()
        val images = ArrayList<SharedStream>()
        val rejected = ArrayList<DropShareRejection>()
        var sawBlank = false
        val seenUris = HashSet<String>()
        var uriCount = 0
        // 只有一项且剪贴板描述全是图片类型时，描述里的 MIME 才确定属于这一项；否则缺 MIME 的条目不猜
        val soleImageMime = snapshot.mimeTypes
            .takeIf { snapshot.items.size == 1 && it.isNotEmpty() && it.all { m -> m.lowercase(Locale.ROOT).startsWith("image/") } }
            ?.first()
        for ((idx, item) in snapshot.items.withIndex()) {
            val name = displayName(item, idx, snapshot.sensitive)
            val verdict = when {
                item.uri == null -> null
                ++uriCount > MAX_CLIP_URIS -> UriVerdict.Reject(DropShareRejection(name, "剪贴板一次最多处理 $MAX_CLIP_URIS 个文件"))
                else -> classifyUri(item, name, soleImageMime, ownProviderAuthority, seenUris)
            }
            val rawText = item.text?.let(::normalize).orEmpty()
            val sameAsUri = rawText.isNotEmpty() && rawText == item.uri
            // 有的应用把 URI 字符串本身也放进 text：只有这个 URI 确认能作为 content:// 图片发送时才去掉同值文字；
            // 否则文字照常发送（例如 text 与 uri 都是 https 链接，链接本身就是要发的内容）
            val plain = if (sameAsUri && verdict is UriVerdict.Accept) "" else rawText
            val fromHtml = if (plain.isEmpty() && !sameAsUri) item.html?.let(::htmlToText).orEmpty() else ""
            when {
                plain.isNotEmpty() -> texts.add(TextPart(plain, ClipKind.TEXT))
                fromHtml.isNotEmpty() -> texts.add(TextPart(fromHtml, ClipKind.HTML_TEXT))
            }
            when (verdict) {
                is UriVerdict.Accept -> images.add(verdict.stream)
                // 同值的网页链接已经作为文字发送，不再另报「不受支持的位置」
                is UriVerdict.Reject -> if (!(sameAsUri && isWebLink(item.uri))) rejected.add(verdict.rejection)
                null -> when {
                    item.uri != null || plain.isNotEmpty() || fromHtml.isNotEmpty() -> Unit
                    item.hasIntent -> rejected.add(DropShareRejection(HIDDEN_NAME, "是应用内跳转，不是文字或图片"))
                    item.text != null || item.html != null -> sawBlank = true
                    else -> rejected.add(DropShareRejection(HIDDEN_NAME, "类型不支持（${describeMimes(snapshot.mimeTypes)}）"))
                }
            }
        }
        if (texts.isEmpty() && images.isEmpty()) {
            if (rejected.isNotEmpty()) {
                return DropClipResult.Unsupported(
                    rejected.joinToString("；") { "「${it.name}」${it.reason}" } + "。目前可以发送文字、链接和图片；其它文件请用系统「分享」→「小橘传书」。"
                )
            }
            return DropClipResult.Empty(if (sawBlank) BLANK_CLIPBOARD else EMPTY_CLIPBOARD)
        }
        return DropClipResult.Ready(build(texts, images, rejected, snapshot.sensitive))
    }

    private data class TextPart(val text: String, val kind: ClipKind)

    private fun isWebLink(uri: String?): Boolean {
        val scheme = uri?.substringBefore(':', "")?.lowercase(Locale.ROOT)
        return scheme == "http" || scheme == "https"
    }

    private fun describeMimes(mimes: List<String>): String =
        mimes.filter { it.isNotBlank() }.distinct().take(3).joinToString("、").ifEmpty { "未知类型" }

    private sealed class UriVerdict {
        data class Accept(val stream: SharedStream) : UriVerdict()
        data class Reject(val rejection: DropShareRejection) : UriVerdict()
    }

    private fun reject(name: String, reason: String) = UriVerdict.Reject(DropShareRejection(name, reason))

    /** 提示里用的名字：敏感剪贴板一律不写原始文件名。 */
    private fun displayName(item: ClipRawItem, idx: Int, sensitive: Boolean): String {
        val suffix = if (idx > 0) " ${idx + 1}" else ""
        if (sensitive) return HIDDEN_NAME + suffix
        return item.uriName?.takeIf { it.isNotBlank() }
            ?: item.uri.orEmpty().substringAfterLast('/').substringBefore('?').takeIf { it.isNotBlank() && !it.all(Char::isDigit) }
            ?: "剪贴板图片$suffix"
    }

    /** 可发的图片 → Accept；其余写明原因 → Reject；同一 URI 重复出现 → null。name 是给人看的（敏感时已脱敏）。 */
    private fun classifyUri(item: ClipRawItem, name: String, soleImageMime: String?, ownProvider: String, seen: HashSet<String>): UriVerdict? {
        val uri = item.uri ?: return null
        if (!seen.add(uri)) return null
        val scheme = uri.substringBefore(':', "").lowercase(Locale.ROOT)
        val authority = uri.substringAfter("://", "").substringBefore('/').substringAfterLast('@')
        if (scheme != "content") return reject(name, "来自不受支持的位置（只接受其他应用授权的内容）")
        if (authority.equals(ownProvider, ignoreCase = true)) return reject(name, "是本应用自己的文件，不能从剪贴板发送")
        val mime = (item.uriMime?.takeIf { it.isNotBlank() } ?: soleImageMime)?.lowercase(Locale.ROOT)?.trim().orEmpty()
        if (mime.isEmpty()) return reject(name, "无法确认文件类型，没有发送")
        if (!mime.startsWith("image/")) return reject(name, "是 $mime 文件，剪贴板入口只支持文字、链接和图片")
        val size = item.uriSize
        // 上传用的文件名保持原名（对方需要）；屏幕上的提示用 name
        val uploadName = item.uriName?.takeIf { it.isNotBlank() } ?: name
        return when {
            size != null && size > DropLimits.MAX_FILE_BYTES -> reject(name, "超过 50 MB")
            size != null && size == 0L -> reject(name, "文件为空")
            else -> UriVerdict.Accept(SharedStream(uri, uploadName, mime, size))
        }
    }

    private fun build(texts: List<TextPart>, images: List<SharedStream>, rejected: List<DropShareRejection>, sensitive: Boolean): DropClipPreview {
        val notices = ArrayList<String>()
        val items = ArrayList<DropShareItem>()
        val skipped = ArrayList(rejected)
        // 剪贴板多段文字合成一段发送（对方收到的是一条消息），并在 50 项总上限里为它预留一个位置
        val fullText = texts.joinToString("\n") { it.text }
        var text = fullText
        val imageSlots = DropLimits.MAX_ITEMS_PER_SHARE - if (text.isNotEmpty()) 1 else 0
        for ((i, img) in images.withIndex()) {
            if (items.size >= imageSlots) {
                val name = if (sensitive) "$HIDDEN_NAME ${i + 1}" else img.displayName
                skipped.add(DropShareRejection(name, "一次最多发送 ${DropLimits.MAX_ITEMS_PER_SHARE} 项"))
            } else {
                items.add(DropShareItem.File(img))
            }
        }
        val textKind = when {
            texts.isEmpty() -> null
            texts.size == 1 && DropInboxFilter.singleLink(texts[0].text) != null -> ClipKind.LINK
            texts.all { it.kind == ClipKind.HTML_TEXT } -> ClipKind.HTML_TEXT
            else -> ClipKind.TEXT
        }
        if (text.isNotEmpty()) {
            // 同时受 10 万字与 200 KB（JSON 转义后 UTF-8）约束：中文 10 万字有 300 KB，会被服务端 256 KiB 的 JSON 上限拒收
            val fit = DropTextBudget.fit(text)
            text = fit.text
            if (fit.cutByChars) {
                notices.add("内容共 ${fullText.length} 字，超过单次上限 ${DropLimits.MAX_TEXT_CHARS} 字，只会发送前 ${text.length} 字。")
            } else if (fit.cutByBytes) {
                notices.add(
                    "内容约 ${DropTextBudget.jsonBytes(fullText) / 1024} KB，超过单次上限 ${DropTextBudget.BYTES_LABEL}" +
                        "（中文约 6.8 万字），只会发送前 ${text.length} 字。"
                )
            }
            if (text.isNotEmpty()) items.add(DropShareItem.Text(text))
        }
        if (skipped.isNotEmpty()) notices.add("已跳过：" + skipped.joinToString("、") { "「${it.name}」${it.reason}" })
        val chars = if (text.isEmpty()) 0 else charCount(text)
        if (sensitive) {
            notices.add(0, "来源应用把这段内容标记为敏感（可能是密码或验证码），预览已隐藏。确认要发出去再点发送。")
        } else if (images.isEmpty() && OTP_RE.matches(text)) {
            notices.add(0, "这看起来像验证码，确认要发出去再点发送。")
        }
        val fileItems = items.filterIsInstance<DropShareItem.File>()
        val kind = when {
            textKind == null -> ClipKind.IMAGE
            fileItems.isEmpty() -> textKind
            else -> ClipKind.MIXED
        }
        val knownBytes = fileItems.sumOf { it.stream.size ?: 0L }
        val imageBadge = buildString {
            append(if (fileItems.size == 1) "图片" else "${fileItems.size} 张图片")
            if (knownBytes > 0) append(" · ").append(DropFormat.bytes(knownBytes))
        }
        val textBadge = when (textKind) {
            ClipKind.LINK -> "链接"
            ClipKind.HTML_TEXT -> "网页文字 · $chars 字"
            else -> "文字 · $chars 字"
        }
        val badge = when (kind) {
            ClipKind.IMAGE -> imageBadge
            ClipKind.MIXED -> "$imageBadge + $textBadge"
            else -> textBadge
        }
        val preview = when {
            sensitive && text.isNotEmpty() && fileItems.isNotEmpty() -> "（${fileItems.size} 个文件与 $chars 字文字，已隐藏预览）"
            sensitive && text.isNotEmpty() -> "•".repeat(minOf(chars, 12)) + "（$chars 字，已隐藏）"
            sensitive -> "（${fileItems.size} 个文件，已隐藏预览）"
            text.isNotEmpty() && fileItems.isEmpty() -> previewOf(text)
            text.isNotEmpty() -> fileItems.joinToString("、") { it.stream.displayName } + "\n" + previewOf(text)
            else -> fileItems.joinToString("、") { it.stream.displayName }
        }
        return DropClipPreview(DropShareBatch(items, skipped), kind, badge, preview, notices, sensitive)
    }
}
