package org.orangehub.app

import java.io.File
import java.io.FilterOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.text.Normalizer
import java.util.Locale
import java.util.zip.Deflater
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * 文件夹的纯逻辑（不依赖 Android 运行时，JVM 单测）：
 *  - 「小橘传书」传文件夹：遍历 → 打包成「<文件夹名>.zip」，打包后必须 ≤ 50 MB；
 *  - 文件共享页选文件夹：遍历结果交给网页按相对路径上传（规则与 family-hub/share-paths.js 一致）。
 * 遍历只经过 FolderSource 接口，Android 端用 SAF（DocumentsContract）实现，单测用内存目录树。
 * 绝不静默丢文件：系统垃圾文件计数提示；读不到 / 名称不合法 / 层级过深的条目逐项列出，由调用方让用户确认；
 * 超过文件数或原始大小上限、根目录读不出、文件夹为空时整体阻断。
 */
object FolderRules {
    /** 与网页 MAX_FOLDER_UPLOAD_FILES 一致（不含系统文件）。 */
    const val MAX_FILES = 5000

    /** 与 share-paths.js 一致：相对路径（含文件夹名本身）的总长、单段长度与层数。 */
    const val MAX_PATH = 1024
    const val MAX_SEGMENT = 255
    const val MAX_DEPTH = 32

    /** 打包前的原始总大小上限：再大的文件夹压缩后也几乎不可能落到 50 MB 以内，提前阻断，不白白读几分钟。 */
    const val MAX_TOTAL_BYTES = 1024L * 1024 * 1024

    private val JUNK_FILES = setOf("desktop.ini", "thumbs.db", "ehthumbs.db", "ehthumbs_vista.db", ".ds_store", ".localized", "icon\r")
    private val JUNK_DIRS = setOf("__macosx", ".spotlight-v100", ".trashes", ".fseventsd", ".temporaryitems", "\$recycle.bin", "system volume information")
    private val CONTROL = Regex("[\\u0000-\\u001f\\u007f]")
    private val DRIVE = Regex("^[A-Za-z]:$")
    private val UNSAFE_ARCHIVE = Regex("[\\\\/:*?\"<>|\\u0000-\\u001f\\u007f]")

    fun isJunkFile(name: String): Boolean {
        val lower = name.lowercase(Locale.ROOT)
        return lower in JUNK_FILES || lower.startsWith("._")
    }

    fun isJunkDir(name: String): Boolean = name.lowercase(Locale.ROOT) in JUNK_DIRS

    /** 分享进来的条目是不是目录（SAF 目录类型与常见文件管理器的写法）。 */
    fun isDirectoryMime(mime: String?): Boolean {
        val m = mime?.lowercase(Locale.ROOT)?.substringBefore(';')?.trim().orEmpty()
        return m == "vnd.android.document/directory" || m == "resource/folder" || m == "inode/directory" || m == "vnd.android.cursor.dir/directory"
    }

    fun nfc(s: String): String = Normalizer.normalize(s, Normalizer.Form.NFC)

    /** 单个文件 / 目录名能否原样成为路径的一段（不含 / 与 \，不是 . 或 ..，无控制字符，不超长）。 */
    fun isValidSegment(seg: String): Boolean =
        seg.isNotEmpty() && seg != "." && seg != ".." && seg.length <= MAX_SEGMENT &&
            !seg.contains('/') && !seg.contains('\\') && !CONTROL.containsMatchIn(seg)

    /** 等价于 share-paths.js 的 normalizeShareRelPath(raw).ok：也用来拦截 ZIP Slip（绝对路径、..、盘符、反斜杠）。 */
    fun isValidRelPath(raw: String): Boolean {
        if (raw.isEmpty() || raw.length > MAX_PATH) return false
        if (CONTROL.containsMatchIn(raw) || raw.contains('\\') || raw.startsWith("/")) return false
        val segs = raw.split('/')
        if (segs.size > MAX_DEPTH) return false
        for (s in segs) {
            if (s.isEmpty() || s == "." || s == ".." || s.length > MAX_SEGMENT) return false
        }
        if (segs.size > 1 && DRIVE.matches(segs[0])) return false
        return true
    }

    /** 压缩包与包内顶层目录的名字：去掉路径分隔符与 Windows 不允许的字符，首尾不留点和空格，最长 120 个字符。 */
    fun safeArchiveName(raw: String?, fallback: String = "文件夹"): String {
        var s = nfc(raw.orEmpty()).replace(UNSAFE_ARCHIVE, "_").trim().trim('.', ' ')
        if (s.isEmpty() || s.all { it == '_' }) s = fallback
        if (s.length > 120) {
            s = s.take(120)
            if (s.last().isHighSurrogate()) s = s.dropLast(1)
            s = s.trimEnd('.', ' ')
        }
        return s
    }

    /** 已有文件名（不分大小写，解压到 Windows / macOS 时会冲突）时改成「名称 (2).ext」。 */
    fun uniqueName(name: String, taken: Set<String>, isDir: Boolean): String {
        if (name.lowercase(Locale.ROOT) !in taken) return name
        val dot = if (isDir) -1 else name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0 && name.length - dot <= 32) name.substring(dot) else ""
        val base = if (ext.isEmpty()) name else stem
        var n = 2
        while (true) {
            val suffix = " ($n)"
            var body = base.take((MAX_SEGMENT - suffix.length - ext.length).coerceAtLeast(1))
            if (body.last().isHighSurrogate()) body = body.dropLast(1)
            val candidate = body + suffix + ext
            if (candidate.lowercase(Locale.ROOT) !in taken) return candidate
            n++
        }
    }
}

/** 某个目录下的一项。readable=false 表示没有可读的字节流（如云端占位的虚拟文件）。 */
data class FolderChild<H>(
    val name: String,
    val isDir: Boolean,
    val size: Long?,
    val handle: H,
    val readable: Boolean = true,
    val lastModified: Long = 0L
)

interface FolderSource<H> {
    /** 列出目录内容；null 表示无法读取（无权限、IO 错误、来源应用已撤销授权）。 */
    fun list(dir: H): List<FolderChild<H>>?

    /** 目录的唯一标识，用来发现符号链接造成的环。 */
    fun identity(dir: H): String
}

/** relPath 是去重后的包内 / 上传相对路径（不含顶层文件夹名）；rawName 是来源里的原始文件名；size 为 -1 表示来源没给大小。 */
data class FolderFileEntry<H>(val relPath: String, val rawName: String, val size: Long, val handle: H, val lastModified: Long)

/** 读不出或无法原样保留、需要用户确认跳过的条目（path 为相对路径，reason 给人看）。 */
data class FolderProblem(val path: String, val reason: String)

sealed class FolderBlock(val message: String) {
    class Unreadable : FolderBlock("无法读取这个文件夹，请重新选择或检查权限")
    class Empty(val junk: Int) : FolderBlock(if (junk > 0) "文件夹里只有系统文件（已跳过 $junk 个），没有可发送的内容" else "文件夹是空的，没有可发送的内容")
    class TooManyFiles(val limit: Int) : FolderBlock("文件夹超过 $limit 个文件，请分批发送")
    class TooLarge(total: Long, limit: Long) : FolderBlock("文件夹原始大小 ${DropFormat.bytes(total)} 超过 ${DropFormat.bytes(limit)} 上限，请分批发送")

    /** 一个可读的文件都没有，但有读不到 / 名称不合法的条目：报读不到的原因，不误报「空文件夹」。 */
    class AllUnreadable(val problems: List<FolderProblem>) : FolderBlock(
        "文件夹里的 ${problems.size} 项都无法读取（如「${problems.first().path}」：${problems.first().reason}），没有可发送的内容"
    )

    /** 压缩包条目（文件 + 空文件夹 + 顶层文件夹）超过上限。 */
    class TooManyEntries(val limit: Int) : FolderBlock("文件与空文件夹合计超过 $limit 项，请分批发送")
}

data class FolderScan<H>(
    val rootName: String,
    val files: List<FolderFileEntry<H>>,
    /** 没有任何文件的目录（相对路径），打包时作为空目录保留。 */
    val emptyDirs: List<String>,
    val junkSkipped: Int,
    val problems: List<FolderProblem>,
    val block: FolderBlock?,
    val totalBytes: Long
) {
    val ok: Boolean get() = block == null
}

object FolderWalker {
    /**
     * 广度优先遍历（每层按名称排序，结果与遍历顺序无关）。目录先于文件占用名字；同一目录下不分大小写重名的改名为「名称 (2)」。
     * 超过文件数 / 原始大小上限即停止并阻断。
     */
    fun <H> scan(
        source: FolderSource<H>,
        root: H,
        rootDisplayName: String?,
        maxFiles: Int = FolderRules.MAX_FILES,
        maxTotalBytes: Long = FolderRules.MAX_TOTAL_BYTES,
        isCancelled: () -> Boolean = { false },
        /** 压缩包条目上限（文件 + 空文件夹 + 顶层文件夹）；网页上传不保留空文件夹，传 Int.MAX_VALUE。 */
        maxEntries: Int = maxFiles
    ): FolderScan<H> {
        val rootName = FolderRules.safeArchiveName(rootDisplayName)
        val files = ArrayList<FolderFileEntry<H>>()
        val emptyDirs = ArrayList<String>()
        val problems = ArrayList<FolderProblem>()
        var junk = 0
        var total = 0L
        fun result(block: FolderBlock?) = FolderScan(rootName, if (block == null) files else emptyList(), emptyDirs, junk, problems, block, total)

        val seen = HashSet<String>()
        seen.add(source.identity(root))
        val rootChildren = source.list(root) ?: return result(FolderBlock.Unreadable())
        // (目录句柄, 相对路径, 已列出的子项)
        val queue = ArrayDeque<Triple<H, String, List<FolderChild<H>>>>()
        queue.add(Triple(root, "", rootChildren))
        while (queue.isNotEmpty()) {
            if (isCancelled()) throw FolderCancelledException()
            val (_, dirRel, children) = queue.removeFirst()
            val sorted = children.sortedWith(compareBy<FolderChild<H>>({ FolderRules.nfc(it.name).lowercase(Locale.ROOT) }, { it.name }))
            val taken = HashSet<String>()
            var kept = 0
            // 目录先占名字，文件与目录重名时改文件名
            for (c in sorted.filter { it.isDir } + sorted.filter { !it.isDir }) {
                val shownPath = if (dirRel.isEmpty()) c.name else "$dirRel/${c.name}"
                if (c.isDir && FolderRules.isJunkDir(c.name)) continue
                if (!c.isDir && FolderRules.isJunkFile(c.name)) {
                    junk++
                    continue
                }
                val name = FolderRules.nfc(c.name)
                if (!FolderRules.isValidSegment(name)) {
                    problems.add(FolderProblem(shownPath, "名称不合法"))
                    continue
                }
                val unique = FolderRules.uniqueName(name, taken, c.isDir)
                val rel = if (dirRel.isEmpty()) unique else "$dirRel/$unique"
                // 顶层文件夹名也算进路径的层数与总长（上传与解压后的真实路径）
                if (!FolderRules.isValidRelPath("$rootName/$rel")) {
                    problems.add(FolderProblem(shownPath, if (rel.count { it == '/' } + 2 > FolderRules.MAX_DEPTH) "目录层级过深" else "路径过长"))
                    continue
                }
                if (c.isDir) {
                    if (!seen.add(source.identity(c.handle))) {
                        problems.add(FolderProblem(shownPath, "链接回到了上级目录，已跳过"))
                        continue
                    }
                    val sub = source.list(c.handle)
                    if (sub == null) {
                        problems.add(FolderProblem(shownPath, "无法读取"))
                        continue
                    }
                    taken.add(unique.lowercase(Locale.ROOT))
                    kept++
                    queue.add(Triple(c.handle, rel, sub))
                } else {
                    if (!c.readable) {
                        problems.add(FolderProblem(shownPath, "无法读取（云端占位或受保护的文件）"))
                        continue
                    }
                    taken.add(unique.lowercase(Locale.ROOT))
                    kept++
                    total += (c.size ?: 0L).coerceAtLeast(0L)
                    files.add(FolderFileEntry(rel, c.name, c.size ?: -1L, c.handle, c.lastModified))
                    if (files.size > maxFiles) return result(FolderBlock.TooManyFiles(maxFiles))
                    if (total > maxTotalBytes) return result(FolderBlock.TooLarge(total, maxTotalBytes))
                }
            }
            // 一项都没留下的目录作为空目录保留（父目录由路径隐含）
            if (kept == 0 && dirRel.isNotEmpty()) emptyDirs.add(dirRel)
            if (maxEntries != Int.MAX_VALUE && files.size.toLong() + emptyDirs.size + 1 > maxEntries) return result(FolderBlock.TooManyEntries(maxEntries))
        }
        if (files.isEmpty()) return result(if (problems.isNotEmpty()) FolderBlock.AllUnreadable(problems.toList()) else FolderBlock.Empty(junk))
        return result(null)
    }
}

class FolderCancelledException : IOException("已取消")

/** 打包后超过服务器单次上限：已写出的部分作废。 */
class FolderZipTooLargeException(val limit: Long) : IOException("打包后超过 ${DropFormat.bytes(limit)} 上限，请分批发送")

/** 读完后的字节数与列目录时的大小不一致：文件在读取中被截断或改写，压缩包不能代表它，只能整体作废。 */
class FolderChangedException(val path: String) : IOException("「$path」在读取时大小发生了变化（可能正在被修改），已取消打包")

/** 文件夹里的文件一个都打不开。 */
class FolderNothingReadableException : IOException("文件夹里的文件都无法读取，已取消打包")

/** 文件读到一半出错：压缩包里会留下残缺条目，只能整体作废。 */
class FolderReadAbortException(val path: String, cause: Throwable?) : IOException("读取「$path」时出错，已取消打包", cause)

data class FolderZipResult(val zipBytes: Long, val packedFiles: Int, val emptyDirs: Int, val unreadable: List<FolderProblem>)

object FolderZipper {
    /** 本身已压缩的格式只存储不再压缩：省电省时，包也不会更小。 */
    private val STORED_EXT = setOf(
        "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "avif", "mp4", "mov", "m4v", "mkv", "webm", "3gp",
        "mp3", "m4a", "aac", "ogg", "opus", "flac", "zip", "rar", "7z", "gz", "tgz", "bz2", "xz", "apk", "docx", "xlsx", "pptx", "pdf"
    )

    private class Counting(out: OutputStream, private val limit: Long) : FilterOutputStream(out) {
        var count = 0L
        private fun add(n: Int) {
            count += n
            if (count > limit) throw FolderZipTooLargeException(limit)
        }

        override fun write(b: Int) {
            add(1)
            out.write(b)
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            add(len)
            out.write(b, off, len)
        }
    }

    /** 包内条目名：「顶层文件夹/相对路径」，写入前再校验一次（防 ZIP Slip）。 */
    fun entryName(rootName: String, relPath: String, isDir: Boolean): String {
        val name = if (relPath.isEmpty()) rootName else "$rootName/$relPath"
        require(FolderRules.isValidRelPath(name)) { "unsafe zip entry" }
        return if (isDir) "$name/" else name
    }

    /**
     * 写出 ZIP（UTF-8 文件名，包含顶层文件夹与空目录）。打不开的文件记入 unreadable 并跳过（调用方须让用户确认）；
     * 读到一半出错、超过 maxZipBytes、一个都打不开或被取消则抛异常，调用方删除半成品。写完（或出错）后关闭 out。
     */
    fun <H> write(
        out: OutputStream,
        scan: FolderScan<H>,
        open: (H) -> InputStream?,
        maxZipBytes: Long = DropLimits.MAX_FILE_BYTES,
        isCancelled: () -> Boolean = { false },
        onProgress: (done: Int, total: Int) -> Unit = { _, _ -> }
    ): FolderZipResult {
        require(scan.ok) { "scan blocked" }
        val counting = Counting(out, maxZipBytes)
        val unreadable = ArrayList<FolderProblem>()
        var packed = 0
        val zip = ZipOutputStream(counting, Charsets.UTF_8)
        try {
            zip.putNextEntry(ZipEntry(entryName(scan.rootName, "", isDir = true)))
            zip.closeEntry()
            for (dir in scan.emptyDirs) {
                zip.putNextEntry(ZipEntry(entryName(scan.rootName, dir, isDir = true)))
                zip.closeEntry()
            }
            val buf = ByteArray(64 * 1024)
            for ((idx, f) in scan.files.withIndex()) {
                if (isCancelled()) throw FolderCancelledException()
                onProgress(idx, scan.files.size)
                val name = entryName(scan.rootName, f.relPath, isDir = false)
                val input = try {
                    open(f.handle)
                } catch (e: Exception) {
                    if (e is FolderCancelledException) throw e
                    null
                }
                if (input == null) {
                    unreadable.add(FolderProblem(f.relPath, "无法读取"))
                    continue
                }
                input.use {
                    val ext = f.rawName.substringAfterLast('.', "").lowercase(Locale.ROOT)
                    zip.setLevel(if (ext in STORED_EXT) Deflater.NO_COMPRESSION else Deflater.DEFAULT_COMPRESSION)
                    val entry = ZipEntry(name)
                    if (f.lastModified > 0) entry.time = f.lastModified
                    zip.putNextEntry(entry)
                    var read = 0L
                    while (true) {
                        if (isCancelled()) throw FolderCancelledException()
                        val n = try {
                            it.read(buf)
                        } catch (e: IOException) {
                            throw FolderReadAbortException(f.relPath, e)
                        }
                        if (n < 0) break
                        read += n
                        if (f.size >= 0 && read > f.size) throw FolderChangedException(f.relPath)
                        zip.write(buf, 0, n)
                    }
                    if (f.size >= 0 && read != f.size) throw FolderChangedException(f.relPath)
                    zip.closeEntry()
                }
                packed++
            }
            if (packed == 0) throw FolderNothingReadableException()
            zip.finish()
            zip.flush()
            onProgress(scan.files.size, scan.files.size)
} finally {
            // 出错时 close 里补写目录区也可能再抛异常，这里只负责释放资源
            try {
                zip.close()
            } catch (_: Exception) {
            }
        }
        return FolderZipResult(counting.count, packed, scan.emptyDirs.size, unreadable)
    }
}

/** 面板上给人看的文件夹摘要与提醒。 */
object FolderPackText {
    fun zipName(rootName: String): String = "$rootName.zip"

    fun summary(rootName: String, fileCount: Int, rawBytes: Long, zipBytes: Long?): String {
        val parts = ArrayList<String>(3)
        parts.add("文件夹「$rootName」 · $fileCount 个文件 · 原始 ${DropFormat.bytes(rawBytes)}")
        if (zipBytes != null) parts.add("打包为 ${zipName(rootName)}（${DropFormat.bytes(zipBytes)}）")
        return parts.joinToString(" → ")
    }

    /** 被跳过的条目列表：最多列 maxShown 项，其余写「等 N 项」。 */
    fun problemList(problems: List<FolderProblem>, maxShown: Int = 5): String {
        val shown = problems.take(maxShown).joinToString("、") { "「${it.path}」（${it.reason}）" }
        return if (problems.size > maxShown) "$shown 等 ${problems.size} 项" else shown
    }

    fun notices(junk: Int, emptyDirs: Int, problems: List<FolderProblem>): List<String> {
        val out = ArrayList<String>(3)
        if (problems.isNotEmpty()) out.add("有 ${problems.size} 项无法打包，发送后对方收不到：${problemList(problems)}")
        if (junk > 0) out.add("已跳过 $junk 个系统文件（如 .DS_Store、Thumbs.db）")
        if (emptyDirs > 0) out.add("包含 $emptyDirs 个空文件夹，已原样保留")
        return out
    }
}

/** 打包结果：成功时 stream 指向本应用缓存里的 .zip（mikanhub-pack: 前缀，只有发送通道认）。 */
sealed class DropFolderPackOutcome {
    data class Ready(
        val stream: SharedStream,
        val rootName: String,
        val fileCount: Int,
        val rawBytes: Long,
        val zipBytes: Long,
        val junk: Int,
        val emptyDirs: Int,
        val problems: List<FolderProblem>
    ) : DropFolderPackOutcome() {
        val summary: String get() = FolderPackText.summary(rootName, fileCount, rawBytes, zipBytes)
        val notices: List<String> get() = FolderPackText.notices(junk, emptyDirs, problems)
    }

    data class Blocked(val name: String, val message: String) : DropFolderPackOutcome()
}

/** 打包后的一批内容在面板上怎么展示：摘要、需不需要先确认、确认面板的提醒。 */
data class FolderBatchPlan(
    val batch: DropShareBatch,
    val summary: String,
    val badge: String,
    val previewText: String,
    val notices: List<String>,
    /** 有读不到 / 被拦下的条目：必须先让用户看清并确认「仍然发送其余内容」。 */
    val needsConfirm: Boolean,
    /** batch 为空时面板上的失败说明。 */
    val failureMessage: String
)

object DropFolderBatch {
    fun plan(
        rest: ShareInput,
        ready: List<DropFolderPackOutcome.Ready>,
        blocked: List<DropFolderPackOutcome.Blocked>
    ): FolderBatchPlan {
        val action = rest.action?.takeIf { it == DropShareParser.ACTION_SEND || it == DropShareParser.ACTION_SEND_MULTIPLE }
            ?: DropShareParser.ACTION_SEND_MULTIPLE
        val parsed = DropShareParser.parse(rest.copy(action = action, streams = rest.streams + ready.map { it.stream }))
        // 打包出的 .zip 也可能被 50 项上限挤掉：这时 parsed.rejected 里会如实写明
        val all = DropShareBatch(parsed.items, blocked.map { DropShareRejection(it.name, it.message) } + parsed.rejected)
        val single = ready.singleOrNull()?.takeIf { all.items.size == 1 && all.items[0] == DropShareItem.File(it.stream) }
        val summary = when {
            single != null -> single.summary
            ready.isEmpty() && all.isEmpty && blocked.size == 1 -> "文件夹「${blocked[0].name}」"
            ready.isNotEmpty() -> "含 ${ready.size} 个文件夹（已打包 .zip） · " + DropShareParser.summary(all)
            all.isEmpty -> "没有可发送的内容"
            else -> DropShareParser.summary(all)
        }
        val notices = ArrayList<String>()
        for (r in ready) {
            val prefix = if (ready.size > 1) "「${r.rootName}」" else ""
            r.notices.forEach { notices.add(prefix + it) }
        }
        all.rejected.forEach { notices.add("「${it.name}」${it.reason}，不会发送") }
        val failure = all.rejected.joinToString("\n") { "「${it.name}」${it.reason}" }.ifEmpty { "没有可发送的内容" }
        return FolderBatchPlan(
            batch = all,
            summary = summary,
            badge = if (single != null) "文件夹 · 已打包为 ${single.stream.displayName}" else "已打包 ${ready.size} 个文件夹",
            previewText = single?.summary ?: DropShareParser.summary(all),
            notices = notices,
            needsConfirm = !all.isEmpty && (ready.any { it.problems.isNotEmpty() } || all.rejected.isNotEmpty()),
            failureMessage = failure
        )
    }
}

/**
 * 文件共享页「选择文件夹」（App 内 WebView）：网页点隐藏的 <input accept="application/x-mikanhub-folder">，
 * 原生据此改开系统目录选择器，遍历后把文件的 content:// URI 按顺序交给 WebView（网页拿到真实 File，流式上传），
 * 同时留一份清单（相对路径、文件名、大小、跳过的条目），网页通过桥接 takePickedFolder 取回并逐项核对后再加入草稿。
 */
object NativeFolderPick {
    const val ACCEPT_MARKER = "application/x-mikanhub-folder"

    /** 清单只给紧接着的那次 change 用：超过这个时间没被取走就作废。 */
    const val MANIFEST_TTL_MS = 2L * 60 * 1000

    fun isFolderRequest(acceptTypes: Array<String>?): Boolean =
        acceptTypes.orEmpty().flatMap { it.split(',') }.any { it.trim().lowercase(Locale.ROOT) == ACCEPT_MARKER }

    /** 需要逐个核对内容摘要的同名同大小文件，合计最多读这么多字节；更多就整批拒绝（无法 100% 确认一一对应）。 */
    const val MAX_DIGEST_BYTES = 256L * 1024 * 1024

    /**
     * 只凭文件名与大小分不清的条目（同名且同大小，或大小未知的同名文件）：它们在 WebView 交回的顺序里若被调换，
     * 网页的逐项核对无法发现，所以这些条目必须再带上 SHA-256，由网页逐个比对文件内容。
     */
    fun <H> ambiguousIndices(scan: FolderScan<H>): Set<Int> {
        val names = scan.files.map { FolderRules.nfc(it.rawName) }
        val sameName = names.groupingBy { it }.eachCount()
        val keys = scan.files.mapIndexed { i, f -> names[i] + "\u0000" + (if (f.size >= 0) f.size.toString() else "?") }
        val sameKey = keys.groupingBy { it }.eachCount()
        // 大小未知的文件与任何同名文件都可能混淆
        val unknownNames = scan.files.indices.filter { scan.files[it].size < 0 }.map { names[it] }.toSet()
        val out = HashSet<Int>()
        for (i in scan.files.indices) {
            if ((sameKey[keys[i]] ?: 0) > 1) out.add(i)
            else if ((sameName[names[i]] ?: 0) > 1 && names[i] in unknownNames) out.add(i)
        }
        return out
    }

    /** 读完整个流的 SHA-256（十六进制小写）。 */
    fun sha256Hex(input: InputStream): String {
        val md = java.security.MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /**
     * 网页用的清单：path 含顶层文件夹名（同 webkitRelativePath），顺序与交给 WebView 的 URI 一一对应；
     * requestId 绑定这一次选择，网页只认一次；digests 给 ambiguousIndices 里的每一项都必须提供。
     */
    fun <H> manifest(token: String, scan: FolderScan<H>, requestId: String = token, digests: Map<Int, String> = emptyMap()): org.json.JSONObject {
        val need = ambiguousIndices(scan)
        require(need.all { digests[it]?.matches(Regex("^[0-9a-f]{64}$")) == true }) { "missing digest for ambiguous entries" }
        val files = org.json.JSONArray()
        for ((i, f) in scan.files.withIndex()) {
            val o = org.json.JSONObject()
                .put("path", "${scan.rootName}/${f.relPath}")
                .put("name", f.rawName)
                .put("size", f.size)
            digests[i]?.let { o.put("sha256", it) }
            files.put(o)
        }
        val problems = org.json.JSONArray()
        for (p in scan.problems) problems.put(org.json.JSONObject().put("path", "${scan.rootName}/${p.path}").put("reason", p.reason))
        return org.json.JSONObject()
            .put("v", 1)
            .put("ok", true)
            .put("token", token)
            .put("requestId", requestId)
            .put("rootName", scan.rootName)
            .put("files", files)
            .put("junk", scan.junkSkipped)
            .put("emptyFolders", scan.emptyDirs.size)
            .put("problems", problems)
    }

    /** 上传场景的说法（与网页文件夹上传的提示一致）；发送场景沿用 FolderBlock.message。 */
    fun uploadMessage(block: FolderBlock): String = when (block) {
        is FolderBlock.TooManyFiles -> "文件夹最多上传 ${block.limit} 个文件（不含系统文件），请分批上传"
        is FolderBlock.AllUnreadable -> "文件夹里的 ${block.problems.size} 项都无法读取（如「${block.problems.first().path}」），未添加任何文件"
        is FolderBlock.Empty -> if (block.junk > 0) "只有系统文件，已跳过 ${block.junk} 个" else "文件夹是空的"
        else -> block.message
    }

    /** 选了却不能用（空 / 超限 / 读不出）：告诉网页原因，网页 Toast 提示。 */
    fun failure(message: String, requestId: String? = null, cancelled: Boolean = false, busy: Boolean = false): org.json.JSONObject =
        org.json.JSONObject().put("v", 1).put("ok", false).put("message", message).put("requestId", requestId ?: org.json.JSONObject.NULL)
            .put("cancelled", cancelled).put("busy", busy)
}

/**
 * SAF 的 URI 落在哪个目录上：选择器给的 tree URI（/tree/{id}）从树根开始；树里某个子目录的文档 URI
 * （/tree/{treeId}/document/{docId}，分享子目录时常见）必须从这个子目录开始，绝不扩大到整棵授权树；
 * 普通文档 URI（/document/{id}）从该文档开始。
 */
object SafUriRoot {
    data class Root(val isTree: Boolean, val treeId: String?, val documentId: String)

    fun parse(pathSegments: List<String>): Root? = when {
        pathSegments.size == 2 && pathSegments[0] == "tree" && pathSegments[1].isNotEmpty() -> Root(true, pathSegments[1], pathSegments[1])
        pathSegments.size == 4 && pathSegments[0] == "tree" && pathSegments[2] == "document" && pathSegments[1].isNotEmpty() && pathSegments[3].isNotEmpty() ->
            Root(true, pathSegments[1], pathSegments[3])
        pathSegments.size == 2 && pathSegments[0] == "document" && pathSegments[1].isNotEmpty() -> Root(false, null, pathSegments[1])
        else -> null
    }
}

/**
 * 临时打包目录的清理：删除失败（文件仍被占用等）时记进待清理清单，下次清扫时不论新旧都会重试；
 * 清扫只处理打包根目录里的条目，绝不越界删除。
 */
/**
 * 单线程执行器，线程池真正终止（最后一个任务退出）时依次执行登记的回调；终止后才登记的回调立即执行。
 * 用来保证临时打包目录只在打包 / 发送线程彻底退出后才删除。
 */
class TerminationAwareExecutor : java.util.concurrent.ThreadPoolExecutor(
    1, 1, 0L, java.util.concurrent.TimeUnit.MILLISECONDS, java.util.concurrent.LinkedBlockingQueue()
) {
    private val callbacks = ArrayList<() -> Unit>()
    private var done = false

    fun onTerminated(cb: () -> Unit) {
        val runNow = synchronized(callbacks) {
            if (done) true else {
                callbacks.add(cb)
                false
            }
        }
        if (runNow) cb()
    }

    override fun terminated() {
        super.terminated()
        val pending = synchronized(callbacks) {
            done = true
            callbacks.toList().also { callbacks.clear() }
        }
        pending.forEach { runCatching { it() } }
    }
}

object PackDirCleaner {
    const val PENDING_FILE = ".pending-cleanup"

    private fun inside(root: File, f: File): Boolean = try {
        f.canonicalPath.startsWith(root.canonicalPath + File.separator)
    } catch (_: IOException) {
        false
    }

    fun delete(root: File, dir: File, deleter: (File) -> Boolean = { it.deleteRecursively() }): Boolean {
        if (!inside(root, dir)) return false
        val ok = !dir.exists() || deleter(dir)
        if (!ok) recordPending(root, dir)
        return ok
    }

    @Synchronized
    private fun recordPending(root: File, dir: File) {
        root.mkdirs()
        File(root, PENDING_FILE).appendText(dir.name + "\n")
    }

    /** 先重试待清理清单，再删掉超过 staleMs 的旧会话目录；返回删掉的目录数。 */
    @Synchronized
    fun sweep(root: File, now: Long, staleMs: Long, deleter: (File) -> Boolean = { it.deleteRecursively() }): Int {
        if (!root.isDirectory) return 0
        var removed = 0
        val pending = File(root, PENDING_FILE)
        val still = ArrayList<String>()
        if (pending.isFile) {
            for (name in pending.readLines().map { it.trim() }.filter { it.isNotEmpty() }.distinct()) {
                val d = File(root, name)
                if (!inside(root, d) || !d.exists()) continue
                if (deleter(d)) removed++ else still.add(name)
            }
            if (still.isEmpty()) pending.delete() else pending.writeText(still.joinToString("\n", postfix = "\n"))
        }
        root.listFiles()?.forEach {
            if (it.name == PENDING_FILE || it.name in still) return@forEach
            if (now - it.lastModified() > staleMs) {
                if (deleter(it)) removed++ else {
                    still.add(it.name)
                    recordPending(root, it)
                }
            }
        }
        return removed
    }
}
