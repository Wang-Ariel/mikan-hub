package org.orangehub.app

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.util.Log
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.util.UUID

/**
 * 系统存储访问框架（SAF）上的文件夹：ACTION_OPEN_DOCUMENT_TREE 选出的 tree URI，
 * 或其他应用分享过来、本应用有权读取其子项的目录文档 URI。句柄是 documentId。
 * DocumentsProvider 不暴露符号链接；即使提供方跟随了链接，FolderWalker 的环检测与层级上限也会拦住。
 */
class SafFolderSource private constructor(
    private val resolver: ContentResolver,
    private val base: Uri,
    private val tree: Boolean,
    /** 实际要发送的目录：树里分享的是子目录时就是这个子目录，绝不是整棵授权树的根。 */
    val rootId: String
) : FolderSource<String> {

    /** 目录选择器给的 tree URI（有整棵树的读权限）；否则是分享来的单个目录文档。 */
    val isTree: Boolean get() = tree

    private val authority: String = base.authority.orEmpty()

    fun documentUri(id: String): Uri =
        if (tree) DocumentsContract.buildDocumentUriUsingTree(base, id) else DocumentsContract.buildDocumentUri(authority, id)

    private fun childrenUri(id: String): Uri =
        if (tree) DocumentsContract.buildChildDocumentsUriUsingTree(base, id) else DocumentsContract.buildChildDocumentsUri(authority, id)

    override fun identity(dir: String): String = dir

    override fun list(dir: String): List<FolderChild<String>>? = try {
        resolver.query(childrenUri(dir), COLUMNS, null, null, null)?.use { c ->
            // 云端提供方可能先返回部分结果并标记「仍在加载」：当作读不全，不能把缺的部分静默当成不存在
            if (c.extras?.getBoolean(DocumentsContract.EXTRA_LOADING, false) == true) return@use null
            val out = ArrayList<FolderChild<String>>(c.count.coerceAtLeast(0))
            val iId = c.getColumnIndex(Document.COLUMN_DOCUMENT_ID)
            val iName = c.getColumnIndex(Document.COLUMN_DISPLAY_NAME)
            val iMime = c.getColumnIndex(Document.COLUMN_MIME_TYPE)
            val iSize = c.getColumnIndex(Document.COLUMN_SIZE)
            val iFlags = c.getColumnIndex(Document.COLUMN_FLAGS)
            val iMod = c.getColumnIndex(Document.COLUMN_LAST_MODIFIED)
            if (iId < 0) return@use null
            while (c.moveToNext()) {
                val id = if (c.isNull(iId)) null else c.getString(iId)
                if (id.isNullOrEmpty()) {
                    // 提供方没给出文档 id：无法打开，也无法安全地当成目录展开——记为读不到，绝不悄悄跳过
                    val shown = if (iName >= 0 && !c.isNull(iName)) c.getString(iName) else null
                    out.add(FolderChild(shown?.takeIf { it.isNotBlank() } ?: "（未命名条目）", isDir = false, size = null, handle = "", readable = false))
                    continue
                }
                val name = if (iName >= 0 && !c.isNull(iName)) c.getString(iName) else id.substringAfterLast('/')
                val mime = if (iMime >= 0 && !c.isNull(iMime)) c.getString(iMime) else ""
                val flags = if (iFlags >= 0 && !c.isNull(iFlags)) c.getInt(iFlags) else 0
                out.add(
                    FolderChild(
                        name = name,
                        isDir = mime == Document.MIME_TYPE_DIR,
                        size = if (iSize >= 0 && !c.isNull(iSize)) c.getLong(iSize) else null,
                        handle = id,
                        readable = (flags and Document.FLAG_VIRTUAL_DOCUMENT) == 0,
                        lastModified = if (iMod >= 0 && !c.isNull(iMod)) c.getLong(iMod) else 0L
                    )
                )
            }
            out
        }
    } catch (_: Exception) {
        null
    }

    fun displayName(id: String): String? = try {
        resolver.query(documentUri(id), arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    } catch (_: Exception) {
        null
    }

    fun open(id: String): InputStream? = resolver.openInputStream(documentUri(id))

    companion object {
        private val COLUMNS = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE,
            Document.COLUMN_FLAGS,
            Document.COLUMN_LAST_MODIFIED
        )

        private fun from(resolver: ContentResolver, uri: Uri): SafFolderSource? {
            if (uri.scheme != "content" || uri.authority.isNullOrEmpty()) return null
            val root = SafUriRoot.parse(uri.pathSegments) ?: return null
            return SafFolderSource(resolver, uri, root.isTree, root.documentId)
        }

        /** 目录选择器的结果：只接受 tree URI。 */
        fun forTree(resolver: ContentResolver, treeUri: Uri): SafFolderSource? = try {
            if (DocumentsContract.isTreeUri(treeUri)) from(resolver, treeUri) else null
        } catch (_: Exception) {
            null
        }

        /**
         * 分享进来的目录：树内子目录的文档 URI 从该子目录开始（不扩大到授权树根）；普通目录文档 URI 能否列出子项
         * 取决于分享来源给的授权，列不出时由遍历如实报告。
         */
        fun forShared(context: Context, uri: Uri): SafFolderSource? = try {
            if (DocumentsContract.isTreeUri(uri) || DocumentsContract.isDocumentUri(context, uri)) from(context.contentResolver, uri) else null
        } catch (_: Exception) {
            null
        }
    }
}

/** 把 SAF 文件夹打包成缓存目录里的「文件夹名.zip」；临时包随 Activity 结束删除，遗留的旧包下次启动时清理。 */
object DropFolderPacker {
    private const val TAG = "DropFolderPack"
    const val URI_PREFIX = "mikanhub-pack:"
    private const val DIR = "drop-folder-pack"
    private const val STALE_MS = 6L * 60 * 60 * 1000

    private fun root(ctx: Context): File = File(ctx.cacheDir, DIR)

    /** 每个面板一个独立子目录，互不清理对方正在发送的包。 */
    fun newSessionDir(ctx: Context): File = File(root(ctx), UUID.randomUUID().toString())

    /** 所有删除都串行在这一个线程上：等打包线程真正退出后才删，删不掉的记下来下次重试。 */
    private val cleaner = java.util.concurrent.Executors.newSingleThreadExecutor { r -> Thread(r, "drop-folder-cleanup").apply { isDaemon = true } }

    fun sweepStale(ctx: Context, now: Long = System.currentTimeMillis()) {
        val n = PackDirCleaner.sweep(root(ctx), now, STALE_MS)
        if (n > 0) Log.i(TAG, "swept $n stale folder pack dir(s)")
    }

    /** 启动时在后台清扫历史残留（超过 6 小时的会话目录与上次删不掉的目录）。 */
    fun sweepAsync(ctx: Context) {
        val app = ctx.applicationContext
        cleaner.execute { runCatching { sweepStale(app) } }
    }

    /**
     * 面板关闭：先等打包 / 发送线程退出（最多 15 秒），再删本面板的临时目录；仍删不掉（文件被占用）就记进待清理清单，
     * 下次启动清扫时重试，并写日志。
     */
    fun cleanupAfter(ctx: Context, worker: java.util.concurrent.ExecutorService, sessionDir: File) {
        val rootDir = root(ctx)
        cleaner.execute {
            try {
                worker.shutdownNow()
                if (!worker.awaitTermination(15, java.util.concurrent.TimeUnit.SECONDS)) Log.w(TAG, "pack worker still running; cleanup deferred")
            } catch (_: InterruptedException) {
            }
            if (!PackDirCleaner.delete(rootDir, sessionDir)) Log.w(TAG, "temp folder pack could not be deleted yet; will retry on next start")
        }
    }

    /** 只认本应用打包目录里的文件（规范路径校验），防止借 mikanhub-pack: 读到别的私有文件。 */
    fun openPacked(ctx: Context, uri: String): InputStream? {
        if (!uri.startsWith(URI_PREFIX)) return null
        val f = File(uri.removePrefix(URI_PREFIX)).canonicalFile
        val base = root(ctx).canonicalFile
        if (!f.path.startsWith(base.path + File.separator) || !f.isFile) return null
        return FileInputStream(f)
    }

    fun pack(
        sessionDir: File,
        source: SafFolderSource,
        displayName: String?,
        isCancelled: () -> Boolean,
        unreadableMessage: String? = null,
        onProgress: (String) -> Unit
    ): DropFolderPackOutcome {
        val name = displayName ?: source.displayName(source.rootId)
        val shownName = FolderRules.safeArchiveName(name)
        val scan = FolderWalker.scan(source, source.rootId, name, isCancelled = isCancelled)
        scan.block?.let {
            val msg = if (it is FolderBlock.Unreadable && unreadableMessage != null) unreadableMessage else it.message
            return DropFolderPackOutcome.Blocked(shownName, msg)
        }
        sessionDir.mkdirs()
        var zip = File(sessionDir, FolderPackText.zipName(scan.rootName))
        var n = 2
        while (zip.exists()) zip = File(sessionDir, "${scan.rootName} (${n++}).zip")
        return try {
            val res = FolderZipper.write(
                FileOutputStream(zip), scan,
                open = { source.open(it) },
                isCancelled = isCancelled,
                onProgress = { done, total -> onProgress("正在打包「${scan.rootName}」 $done/$total") }
            )
            DropFolderPackOutcome.Ready(
                stream = SharedStream(URI_PREFIX + zip.absolutePath, zip.name, "application/zip", zip.length()),
                rootName = scan.rootName,
                fileCount = res.packedFiles,
                rawBytes = scan.totalBytes,
                zipBytes = zip.length(),
                junk = scan.junkSkipped,
                emptyDirs = res.emptyDirs,
                problems = scan.problems + res.unreadable
            )
        } catch (e: FolderCancelledException) {
            zip.delete()
            throw e
        } catch (e: Exception) {
            zip.delete()
            val msg = when (e) {
                is FolderZipTooLargeException, is FolderReadAbortException, is FolderNothingReadableException, is FolderChangedException -> e.message.orEmpty()
                else -> "打包失败，请重试"
            }
            DropFolderPackOutcome.Blocked(shownName, msg)
        }
    }
}
