package org.orangehub.app

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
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
    private val tree: Boolean
) : FolderSource<String> {

    /** 目录选择器给的 tree URI（有整棵树的读权限）；否则是分享来的单个目录文档。 */
    val isTree: Boolean get() = tree

    private val authority: String = base.authority.orEmpty()
    val rootId: String = if (tree) DocumentsContract.getTreeDocumentId(base) else DocumentsContract.getDocumentId(base)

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
                val id = c.getString(iId) ?: continue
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

        fun forTree(resolver: ContentResolver, treeUri: Uri): SafFolderSource? = try {
            if (DocumentsContract.isTreeUri(treeUri)) SafFolderSource(resolver, treeUri, tree = true) else null
        } catch (_: Exception) {
            null
        }

        /** 分享进来的目录：tree URI 直接用；普通目录文档 URI 能否列出子项取决于分享来源给的授权，列不出时由遍历如实报告。 */
        fun forShared(context: Context, uri: Uri): SafFolderSource? = try {
            when {
                DocumentsContract.isTreeUri(uri) -> SafFolderSource(context.contentResolver, uri, tree = true)
                DocumentsContract.isDocumentUri(context, uri) -> SafFolderSource(context.contentResolver, uri, tree = false)
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }
}

/** 把 SAF 文件夹打包成缓存目录里的「文件夹名.zip」；临时包随 Activity 结束删除，遗留的旧包下次启动时清理。 */
object DropFolderPacker {
    const val URI_PREFIX = "mikanhub-pack:"
    private const val DIR = "drop-folder-pack"
    private const val STALE_MS = 6L * 60 * 60 * 1000

    private fun root(ctx: Context): File = File(ctx.cacheDir, DIR)

    /** 每个面板一个独立子目录，互不清理对方正在发送的包。 */
    fun newSessionDir(ctx: Context): File = File(root(ctx), UUID.randomUUID().toString())

    fun sweepStale(ctx: Context, now: Long = System.currentTimeMillis()) {
        root(ctx).listFiles()?.forEach { if (now - it.lastModified() > STALE_MS) it.deleteRecursively() }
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
                is FolderZipTooLargeException, is FolderReadAbortException, is FolderNothingReadableException -> e.message.orEmpty()
                else -> "打包失败，请重试"
            }
            DropFolderPackOutcome.Blocked(shownName, msg)
        }
    }
}
