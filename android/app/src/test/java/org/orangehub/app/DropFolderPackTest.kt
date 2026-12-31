package org.orangehub.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream

/** 传文件夹：路径规则、遍历（过滤 / 去重 / 环 / 超限 / 读不出）、ZIP 打包（UTF-8 / 空目录 / 防 ZIP Slip / 上限）与面板摘要。 */
class DropFolderPackTest {

    /** 内存里的目录树：路径即句柄；unreadableDirs 列不出，virtualFiles 无字节流，links 把某目录指回别的目录（模拟符号链接成环）。 */
    private class MemTree(
        val files: Map<String, ByteArray>,
        val dirs: Set<String> = emptySet(),
        val unreadableDirs: Set<String> = emptySet(),
        val virtualFiles: Set<String> = emptySet(),
        val links: Map<String, String> = emptyMap(),
        val unopenable: Set<String> = emptySet(),
        val failMidRead: Set<String> = emptySet(),
        val unknownSize: Set<String> = emptySet(),
        /** 打开时读到的内容与列目录时的大小不一致（读取期间被截断 / 改写）。 */
        val changedOnRead: Map<String, ByteArray> = emptyMap()
    ) : FolderSource<String> {
        private fun real(p: String): String = links[p] ?: p

        override fun list(dir: String): List<FolderChild<String>>? {
            val d = real(dir)
            if (d in unreadableDirs) return null
            val prefix = if (d.isEmpty()) "" else "$d/"
            val names = LinkedHashMap<String, Boolean>()
            for (p in files.keys + dirs + links.keys) {
                if (!p.startsWith(prefix) || p == d) continue
                val rest = p.removePrefix(prefix)
                if (rest.isEmpty()) continue
                val first = rest.substringBefore('/')
                val isDir = rest.contains('/') || p in dirs || p in links
                names[first] = (names[first] ?: false) || isDir
            }
            return names.map { (name, isDir) ->
                val path = prefix + name
                FolderChild(
                    name = name,
                    isDir = isDir,
                    size = if (isDir || path in unknownSize) null else files[path]?.size?.toLong(),
                    handle = path,
                    readable = path !in virtualFiles,
                    lastModified = 1_700_000_000_000L
                )
            }
        }

        override fun identity(dir: String): String = real(dir)

        fun open(path: String): InputStream? {
            if (path in unopenable) return null
            changedOnRead[path]?.let { return ByteArrayInputStream(it) }
            val bytes = files[path] ?: return null
            if (path in failMidRead) {
                return object : InputStream() {
                    var n = 0
                    override fun read(): Int = if (n++ < 3) 'x'.code else throw IOException("disk error /secret/path")
                    override fun read(b: ByteArray, off: Int, len: Int): Int {
                        if (n++ < 1) {
                            b[off] = 'x'.code.toByte()
                            return 1
                        }
                        throw IOException("disk error /secret/path")
                    }
                }
            }
            return ByteArrayInputStream(bytes)
        }
    }

    private fun b(s: String) = s.toByteArray(Charsets.UTF_8)

    private fun unzip(bytes: ByteArray): LinkedHashMap<String, String?> {
        val out = LinkedHashMap<String, String?>()
        ZipInputStream(ByteArrayInputStream(bytes), Charsets.UTF_8).use { z ->
            var e: ZipEntry? = z.nextEntry
            while (e != null) {
                out[e.name] = if (e.isDirectory) null else z.readBytes().toString(Charsets.UTF_8)
                e = z.nextEntry
            }
        }
        return out
    }

    private fun zip(tree: MemTree, root: String = "旅行 2026", maxZip: Long = DropLimits.MAX_FILE_BYTES): Pair<ByteArray, FolderZipResult> {
        val scan = FolderWalker.scan(tree, "", root)
        assertNull(scan.block?.message, scan.block)
        val bos = ByteArrayOutputStream()
        val res = FolderZipper.write(bos, scan, open = { tree.open(it) }, maxZipBytes = maxZip)
        return bos.toByteArray() to res
    }

    // ---------- 路径规则（与 family-hub/share-paths.js 一致） ----------

    @Test
    fun relPathRulesMatchSharePaths() {
        for (ok in listOf("a.txt", "旅行/照片/海边.jpg", "a b/c (2).txt", "x".repeat(255), List(32) { "d" }.joinToString("/"))) {
            assertTrue(ok, FolderRules.isValidRelPath(ok))
        }
        val bad = listOf(
            "", "/etc/passwd", "../x", "a/../../x", "a/./b", "a//b", "a/", "a\\b", "C:/Windows/x", "c:/x",
            "a\u0000b", "a\nb", "x".repeat(256), List(33) { "d" }.joinToString("/"), "a/" + "b".repeat(1023)
        )
        for (p in bad) assertFalse(p, FolderRules.isValidRelPath(p))
        // 单个盘符样子的文件名本身不是路径穿越（与 share-paths.js 一致）
        assertTrue(FolderRules.isValidRelPath("C:"))
    }

    @Test
    fun archiveNameIsSafeAndReadable() {
        assertEquals("旅行 2026", FolderRules.safeArchiveName("旅行 2026"))
        assertEquals("a_b_c", FolderRules.safeArchiveName("a/b\\c"))
        assertEquals("报告_ 草稿_", FolderRules.safeArchiveName("报告: 草稿?"))
        assertEquals("文件夹", FolderRules.safeArchiveName("..."))
        assertEquals("文件夹", FolderRules.safeArchiveName(null))
        assertEquals("文件夹", FolderRules.safeArchiveName("/"))
        assertEquals("hidden", FolderRules.safeArchiveName(".hidden."))
        val long = FolderRules.safeArchiveName("长".repeat(300))
        assertEquals(120, long.length)
        // 不劈开代理对
        val emoji = FolderRules.safeArchiveName("a".repeat(119) + "😀😀")
        assertFalse(emoji.last().isHighSurrogate())
    }

    @Test
    fun junkAndDirectoryMimes() {
        for (j in listOf(".DS_Store", "Thumbs.db", "desktop.ini", "._photo.jpg", "Icon\r")) assertTrue(j, FolderRules.isJunkFile(j))
        assertFalse(FolderRules.isJunkFile("photo.jpg"))
        assertTrue(FolderRules.isJunkDir("__MACOSX"))
        assertTrue(FolderRules.isJunkDir("\$RECYCLE.BIN"))
        assertFalse(FolderRules.isJunkDir("照片"))
        assertTrue(FolderRules.isDirectoryMime("vnd.android.document/directory"))
        assertTrue(FolderRules.isDirectoryMime("resource/folder"))
        assertTrue(FolderRules.isDirectoryMime("inode/directory; charset=binary"))
        assertFalse(FolderRules.isDirectoryMime("application/zip"))
        assertFalse(FolderRules.isDirectoryMime(null))
    }

    @Test
    fun uniqueNameIsCaseInsensitiveAndKeepsExtension() {
        assertEquals("a.txt", FolderRules.uniqueName("a.txt", setOf("b.txt"), isDir = false))
        assertEquals("A (2).txt", FolderRules.uniqueName("A.txt", setOf("a.txt"), isDir = false))
        assertEquals("A (3).txt", FolderRules.uniqueName("A.txt", setOf("a.txt", "a (2).txt"), isDir = false))
        assertEquals("v1.0 (2)", FolderRules.uniqueName("v1.0", setOf("v1.0"), isDir = true))
        val long = FolderRules.uniqueName("x".repeat(255), setOf("x".repeat(255)), isDir = false)
        assertTrue(long.length <= 255 && long.endsWith(" (2)"))
    }

    // ---------- 遍历 ----------

    @Test
    fun scanKeepsTreeFiltersJunkAndKeepsEmptyDirs() {
        val tree = MemTree(
            files = mapOf(
                "照片/海边.jpg" to b("jpg"),
                "照片/2026/元旦.png" to b("png"),
                "文档/说明.txt" to b("说明"),
                "根目录.md" to b("# hi"),
                ".DS_Store" to b("junk"),
                "照片/Thumbs.db" to b("junk"),
                "__MACOSX/照片/._海边.jpg" to b("junk")
            ),
            dirs = setOf("空目录", "照片/空子目录")
        )
        val scan = FolderWalker.scan(tree, "", "旅行 2026")
        assertTrue(scan.ok)
        assertEquals("旅行 2026", scan.rootName)
        assertEquals(listOf("根目录.md", "文档/说明.txt", "照片/海边.jpg", "照片/2026/元旦.png").sorted(), scan.files.map { it.relPath }.sorted())
        assertEquals(2, scan.junkSkipped)
        assertEquals(setOf("空目录", "照片/空子目录"), scan.emptyDirs.toSet())
        assertTrue(scan.problems.isEmpty())
        assertEquals(3L + 3 + 6 + 4, scan.totalBytes)
    }

    @Test
    fun scanRenamesCaseInsensitiveClashesDeterministically() {
        val tree = MemTree(files = mapOf("Readme.txt" to b("1"), "README.txt" to b("2"), "docs/a" to b("3"), "Docs" to b("file named like a dir")))
        val a = FolderWalker.scan(tree, "", "x")
        val b2 = FolderWalker.scan(tree, "", "x")
        assertEquals(a.files.map { it.relPath }, b2.files.map { it.relPath })
        val paths = a.files.map { it.relPath }.toSet()
        // 目录先占名字，同名文件改名；大小写不同的同名文件第二个改名
        assertTrue(paths.containsAll(listOf("docs/a", "Docs (2)", "README.txt", "Readme (2).txt")))
        assertEquals(paths.size, paths.map { it.lowercase() }.toSet().size)
    }

    @Test
    fun scanReportsUnreadableVirtualInvalidAndCycles() {
        val tree = MemTree(
            files = mapOf("ok.txt" to b("ok"), "锁住/secret.txt" to b("s"), "云端.docx" to b("v"), "环/a.txt" to b("a")),
            unreadableDirs = setOf("锁住"),
            virtualFiles = setOf("云端.docx"),
            links = mapOf("环/回到上级" to "")
        )
        val scan = FolderWalker.scan(tree, "", "root")
        assertTrue(scan.ok)
        assertEquals(setOf("ok.txt", "环/a.txt"), scan.files.map { it.relPath }.toSet())
        val reasons = scan.problems.associate { it.path to it.reason }
        assertEquals("无法读取", reasons["锁住"])
        assertTrue(reasons["云端.docx"]!!.startsWith("无法读取"))
        assertTrue(reasons["环/回到上级"]!!.contains("链接"))
    }

    @Test
    fun scanStopsDeepLinkChainsWithoutLooping() {
        // 提供方跟随链接、每层给新 id 的情况：靠层数上限截住并如实列出
        val deep = (1..40).joinToString("/") { "d$it" }
        val tree = MemTree(files = mapOf("$deep/x.txt" to b("x"), "top.txt" to b("t")))
        val scan = FolderWalker.scan(tree, "", "root")
        assertTrue(scan.ok)
        assertEquals(listOf("top.txt"), scan.files.map { it.relPath })
        assertTrue(scan.problems.any { it.reason == "目录层级过深" })
    }

    @Test
    fun scanRejectsInvalidNamesInsteadOfDroppingThem() {
        val tree = MemTree(files = mapOf("good.txt" to b("g"), "bad\u0001name.txt" to b("b"), "..\u0000" to b("z")))
        val scan = FolderWalker.scan(tree, "", "root")
        assertEquals(listOf("good.txt"), scan.files.map { it.relPath })
        assertEquals(2, scan.problems.count { it.reason == "名称不合法" })
    }

    @Test
    fun scanBlocksLimitsEmptyAndUnreadableRoot() {
        val many = MemTree(files = (1..6).associate { "f$it.txt" to b("x") })
        val tooMany = FolderWalker.scan(many, "", "r", maxFiles = 5)
        assertTrue(tooMany.block is FolderBlock.TooManyFiles)
        assertTrue(tooMany.files.isEmpty())
        val tooLarge = FolderWalker.scan(MemTree(files = mapOf("a" to ByteArray(10), "b" to ByteArray(10))), "", "r", maxTotalBytes = 15)
        assertTrue(tooLarge.block is FolderBlock.TooLarge)
        assertTrue(tooLarge.block!!.message.contains("超过"))
        val empty = FolderWalker.scan(MemTree(files = emptyMap(), dirs = setOf("a", "a/b")), "", "r")
        assertTrue(empty.block is FolderBlock.Empty)
        assertEquals("文件夹是空的，没有可发送的内容", empty.block!!.message)
        val junkOnly = FolderWalker.scan(MemTree(files = mapOf(".DS_Store" to b("j"), "Thumbs.db" to b("j"))), "", "r")
        assertTrue(junkOnly.block!!.message.contains("只有系统文件（已跳过 2 个）"))
        val unreadable = FolderWalker.scan(MemTree(files = mapOf("a" to b("a")), unreadableDirs = setOf("")), "", "r")
        assertTrue(unreadable.block is FolderBlock.Unreadable)
    }

    @Test(expected = FolderCancelledException::class)
    fun scanHonoursCancellation() {
        FolderWalker.scan(MemTree(files = mapOf("a/b" to b("x"))), "", "r", isCancelled = { true })
    }

    // ---------- 打包 ----------

    @Test
    fun zipKeepsUtf8TreeRootFolderAndEmptyDirs() {
        val tree = MemTree(
            files = mapOf("照片/海边.jpg" to b("JPEGDATA"), "说明.txt" to b("中文内容 ✓"), "Thumbs.db" to b("junk")),
            dirs = setOf("空目录")
        )
        val (bytes, res) = zip(tree)
        val entries = unzip(bytes)
        assertEquals(setOf("旅行 2026/", "旅行 2026/空目录/", "旅行 2026/照片/海边.jpg", "旅行 2026/说明.txt"), entries.keys)
        assertEquals("中文内容 ✓", entries["旅行 2026/说明.txt"])
        assertEquals("JPEGDATA", entries["旅行 2026/照片/海边.jpg"])
        assertEquals(2, res.packedFiles)
        assertEquals(1, res.emptyDirs)
        assertEquals(bytes.size.toLong(), res.zipBytes)
        // 每个条目都在顶层文件夹之下，没有可以逃出解压目录的名字
        for (name in entries.keys) {
            assertTrue(name.startsWith("旅行 2026/"))
            assertFalse(name.contains("..") || name.startsWith("/") || name.contains('\\'))
        }
        // 本地文件头的通用标志第 11 位（UTF-8 文件名）已置位，解压工具不会把中文名当成 GBK / CP437
        val flags = (bytes[6].toInt() and 0xff) or ((bytes[7].toInt() and 0xff) shl 8)
        assertTrue("EFS flag", flags and 0x0800 != 0)
    }

    @Test
    fun entryNameBlocksZipSlip() {
        for (bad in listOf("../evil", "a/../../evil", "/abs", "a//b", "a\\b", "a/\u0000")) {
            try {
                FolderZipper.entryName("root", bad, isDir = false)
                fail("should reject $bad")
            } catch (_: IllegalArgumentException) {
            }
        }
        assertEquals("root/a/b.txt", FolderZipper.entryName("root", "a/b.txt", isDir = false))
        assertEquals("root/", FolderZipper.entryName("root", "", isDir = true))
    }

    @Test
    fun zipReportsUnopenableFilesInsteadOfDroppingThemSilently() {
        val tree = MemTree(files = mapOf("a.txt" to b("a"), "b.txt" to b("b"), "c.txt" to b("c")), unopenable = setOf("b.txt"))
        val (bytes, res) = zip(tree, root = "r")
        assertEquals(setOf("r/", "r/a.txt", "r/c.txt"), unzip(bytes).keys)
        assertEquals(listOf(FolderProblem("b.txt", "无法读取")), res.unreadable)
        assertEquals(2, res.packedFiles)
    }

    @Test
    fun zipAbortsOnMidReadFailureWithoutLeakingPaths() {
        val tree = MemTree(files = mapOf("a.txt" to b("aaaa"), "坏.bin" to b("bbbb")), failMidRead = setOf("坏.bin"))
        val scan = FolderWalker.scan(tree, "", "r")
        try {
            FolderZipper.write(ByteArrayOutputStream(), scan, open = { tree.open(it) })
            fail("expected abort")
        } catch (e: FolderReadAbortException) {
            assertEquals("坏.bin", e.path)
            assertEquals("读取「坏.bin」时出错，已取消打包", e.message)
            assertFalse(e.message!!.contains("/secret"))
        }
    }

    @Test(expected = FolderNothingReadableException::class)
    fun zipFailsWhenNothingIsReadable() {
        val tree = MemTree(files = mapOf("a" to b("a"), "b" to b("b")), unopenable = setOf("a", "b"))
        val scan = FolderWalker.scan(tree, "", "r")
        FolderZipper.write(ByteArrayOutputStream(), scan, open = { tree.open(it) })
    }

    @Test
    fun zipEnforcesSizeLimitAndCancellation() {
        val big = ByteArray(200_000) { (it * 7919 % 251).toByte() }
        val tree = MemTree(files = mapOf("big.jpg" to big))
        try {
            zip(tree, root = "r", maxZip = 50_000)
            fail("expected too large")
        } catch (e: FolderZipTooLargeException) {
            assertEquals(50_000L, e.limit)
            assertTrue(e.message!!.contains("超过"))
        }
        val scan = FolderWalker.scan(tree, "", "r")
        try {
            FolderZipper.write(ByteArrayOutputStream(), scan, open = { tree.open(it) }, isCancelled = { true })
            fail("expected cancel")
        } catch (_: FolderCancelledException) {
        }
    }

    @Test
    fun compressedMediaIsStoredWhileTextIsDeflated() {
        val text = "重复的中文文本 ".repeat(5000).toByteArray(Charsets.UTF_8)
        val (textZip, _) = zip(MemTree(files = mapOf("log.txt" to text)), root = "r")
        assertTrue("text should shrink", textZip.size < text.size / 10)
        val (jpgZip, _) = zip(MemTree(files = mapOf("same.jpg" to text)), root = "r")
        assertTrue("jpg stored (no compression)", jpgZip.size > text.size)
    }

    // ---------- 面板摘要与确认 ----------

    private fun ready(name: String, problems: List<FolderProblem> = emptyList(), junk: Int = 0) = DropFolderPackOutcome.Ready(
        stream = SharedStream(DropFolderPacker.URI_PREFIX + "/cache/$name.zip", "$name.zip", "application/zip", 2048),
        rootName = name, fileCount = 12, rawBytes = 4096, zipBytes = 2048, junk = junk, emptyDirs = 1, problems = problems
    )

    private val noInput = ShareInput(DropShareParser.ACTION_SEND_MULTIPLE, null, emptyList(), null, emptyList())

    @Test
    fun singleFolderGoesStraightToTargets() {
        val plan = DropFolderBatch.plan(noInput, listOf(ready("旅行", junk = 2)), emptyList())
        assertFalse(plan.needsConfirm)
        assertEquals(1, plan.batch.items.size)
        assertEquals("文件夹「旅行」 · 12 个文件 · 原始 4.0 KB → 打包为 旅行.zip（2.0 KB）", plan.summary)
        assertTrue(plan.notices.any { it.contains("已跳过 2 个系统文件") })
        assertTrue(plan.notices.any { it.contains("1 个空文件夹") })
    }

    @Test
    fun problemsAndBlockedFoldersRequireConfirmation() {
        val withProblem = DropFolderBatch.plan(noInput, listOf(ready("A", listOf(FolderProblem("锁住", "无法读取")))), emptyList())
        assertTrue(withProblem.needsConfirm)
        assertTrue(withProblem.notices.first().contains("有 1 项无法打包") && withProblem.notices.first().contains("「锁住」（无法读取）"))
        assertEquals("文件夹 · 已打包为 A.zip", withProblem.badge)

        val mixed = DropFolderBatch.plan(noInput, listOf(ready("A")), listOf(DropFolderPackOutcome.Blocked("B", "文件夹是空的，没有可发送的内容")))
        assertTrue(mixed.needsConfirm)
        assertTrue(mixed.notices.contains("「B」文件夹是空的，没有可发送的内容，不会发送"))

        val onlyBlocked = DropFolderBatch.plan(noInput, emptyList(), listOf(DropFolderPackOutcome.Blocked("B", "文件夹超过 5000 个文件，请分批发送")))
        assertTrue(onlyBlocked.batch.isEmpty)
        assertFalse(onlyBlocked.needsConfirm)
        assertEquals("文件夹「B」", onlyBlocked.summary)
        assertEquals("「B」文件夹超过 5000 个文件，请分批发送", onlyBlocked.failureMessage)
    }

    @Test
    fun foldersMixWithSharedFilesAndText() {
        val input = ShareInput(
            DropShareParser.ACTION_SEND_MULTIPLE, "*/*", listOf("备注"), null,
            listOf(SharedStream("content://p/1", "a.pdf", "application/pdf", 100))
        )
        val plan = DropFolderBatch.plan(input, listOf(ready("A"), ready("B")), emptyList())
        assertFalse(plan.needsConfirm)
        assertEquals(4, plan.batch.items.size)
        assertEquals(3, plan.batch.fileCount)
        assertTrue(plan.summary.startsWith("含 2 个文件夹（已打包 .zip） · 3 个文件 · 1 段文字"))
    }

    // ---------- App 内网页选文件夹 ----------

    @Test
    fun nativeFolderPickMarkerAndManifest() {
        assertTrue(NativeFolderPick.isFolderRequest(arrayOf("application/x-mikanhub-folder")))
        assertTrue(NativeFolderPick.isFolderRequest(arrayOf("image/*, Application/X-MikanHub-Folder")))
        assertFalse(NativeFolderPick.isFolderRequest(arrayOf("image/*")))
        assertFalse(NativeFolderPick.isFolderRequest(null))

        val tree = MemTree(files = mapOf("子/a.txt" to b("aa"), "b.txt" to b("b"), ".DS_Store" to b("j")), unreadableDirs = setOf("锁"), dirs = setOf("锁", "空"), unknownSize = setOf("b.txt"))
        val scan = FolderWalker.scan(tree, "", "相册")
        val m = NativeFolderPick.manifest("tok", scan)
        assertEquals(1, m.getInt("v"))
        assertTrue(m.getBoolean("ok"))
        assertEquals("相册", m.getString("rootName"))
        val files = m.getJSONArray("files")
        val byPath = (0 until files.length()).associate { files.getJSONObject(it).getString("path") to files.getJSONObject(it) }
        assertEquals(setOf("相册/子/a.txt", "相册/b.txt"), byPath.keys)
        assertEquals("a.txt", byPath["相册/子/a.txt"]!!.getString("name"))
        assertEquals(2L, byPath["相册/子/a.txt"]!!.getLong("size"))
        assertEquals(-1L, byPath["相册/b.txt"]!!.getLong("size"))
        assertEquals(1, m.getInt("junk"))
        assertEquals(1, m.getInt("emptyFolders"))
        assertEquals("相册/锁", m.getJSONArray("problems").getJSONObject(0).getString("path"))
        // 顺序即交给 WebView 的 URI 顺序
        assertEquals(scan.files.map { "相册/${it.relPath}" }, (0 until files.length()).map { files.getJSONObject(it).getString("path") })

        assertEquals("文件夹最多上传 5000 个文件（不含系统文件），请分批上传", NativeFolderPick.uploadMessage(FolderBlock.TooManyFiles(5000)))
        assertEquals("只有系统文件，已跳过 2 个", NativeFolderPick.uploadMessage(FolderBlock.Empty(2)))
        assertEquals("文件夹是空的", NativeFolderPick.uploadMessage(FolderBlock.Empty(0)))
        assertEquals(FolderBlock.Unreadable().message, NativeFolderPick.uploadMessage(FolderBlock.Unreadable()))
        val f = NativeFolderPick.failure("文件夹是空的")
        assertFalse(f.getBoolean("ok"))
        assertNotNull(f.optString("message"))
    }

    // ---------- 复审修复（P1 / P2） ----------

    @Test
    fun safUriRootStartsAtTheSharedSubfolderNotTheTreeRoot() {
        // 选择器给的 tree URI：从树根开始
        assertEquals(SafUriRoot.Root(true, "primary:相册", "primary:相册"), SafUriRoot.parse(listOf("tree", "primary:相册")))
        // 树里分享的子目录：必须从子目录开始，绝不扩大到整棵授权树
        val sub = SafUriRoot.parse(listOf("tree", "primary:相册", "document", "primary:相册/2026/旅行"))!!
        assertTrue(sub.isTree)
        assertEquals("primary:相册", sub.treeId)
        assertEquals("primary:相册/2026/旅行", sub.documentId)
        // 普通文档 URI
        assertEquals(SafUriRoot.Root(false, null, "primary:Download/资料"), SafUriRoot.parse(listOf("document", "primary:Download/资料")))
        for (bad in listOf(emptyList(), listOf("tree"), listOf("tree", ""), listOf("tree", "a", "document"), listOf("tree", "a", "children", "b"), listOf("x", "y"))) {
            assertNull(bad.toString(), SafUriRoot.parse(bad))
        }
        // 从子目录开始遍历时，兄弟目录里的内容不会被打包进来
        val tree = MemTree(files = mapOf("相册/2026/旅行/a.jpg" to b("a"), "相册/2026/工作/机密.txt" to b("s"), "相册/根.txt" to b("r")))
        val scan = FolderWalker.scan(tree, sub.documentId.removePrefix("primary:"), "旅行")
        assertEquals(listOf("a.jpg"), scan.files.map { it.relPath })
    }

    @Test
    fun allUnreadableReportsTheReasonInsteadOfEmpty() {
        val scan = FolderWalker.scan(MemTree(files = mapOf("锁1/a" to b("a"), "锁2/b" to b("b")), unreadableDirs = setOf("锁1", "锁2")), "", "R")
        val block = scan.block
        assertTrue(block is FolderBlock.AllUnreadable)
        assertEquals("文件夹里的 2 项都无法读取（如「锁1」：无法读取），没有可发送的内容", block!!.message)
        assertEquals("文件夹里的 2 项都无法读取（如「锁1」），未添加任何文件", NativeFolderPick.uploadMessage(block))
        val virtualOnly = FolderWalker.scan(MemTree(files = mapOf("云.docx" to b("v")), virtualFiles = setOf("云.docx")), "", "R")
        assertTrue(virtualOnly.block is FolderBlock.AllUnreadable)
    }

    @Test
    fun zipEntriesIncludingEmptyFoldersStayWithinTheLimit() {
        val dirs = (1..6).map { "d$it" }.toSet()
        val tree = MemTree(files = mapOf("f.txt" to b("x")), dirs = dirs)
        val blocked = FolderWalker.scan(tree, "", "R", maxFiles = 5)
        assertTrue(blocked.block is FolderBlock.TooManyEntries)
        assertEquals("文件与空文件夹合计超过 5 项，请分批发送", blocked.block!!.message)
        // 网页上传不保留空文件夹：不计条目上限
        assertTrue(FolderWalker.scan(tree, "", "R", maxFiles = 5, maxEntries = Int.MAX_VALUE).ok)
    }

    @Test
    fun zipAbortsWhenTheBytesReadDoNotMatchTheListedSize() {
        for (changed in listOf(b("ab"), b("abcdefgh"))) {
            val tree = MemTree(files = mapOf("ok.txt" to b("ok"), "改了.txt" to b("abcd")), changedOnRead = mapOf("改了.txt" to changed))
            val scan = FolderWalker.scan(tree, "", "R")
            try {
                FolderZipper.write(ByteArrayOutputStream(), scan, open = { tree.open(it) })
                fail("expected size mismatch abort")
            } catch (e: FolderChangedException) {
                assertEquals("改了.txt", e.path)
                assertTrue(e.message!!.contains("大小发生了变化"))
            }
        }
        // 大小未知的条目不做这项比较
        val unknown = MemTree(files = mapOf("u.txt" to b("abcd")), unknownSize = setOf("u.txt"), changedOnRead = mapOf("u.txt" to b("ab")))
        val r = FolderZipper.write(ByteArrayOutputStream(), FolderWalker.scan(unknown, "", "R"), open = { unknown.open(it) })
        assertEquals(1, r.packedFiles)
    }

    @Test
    fun sameNameSameSizeFilesMustCarryContentDigests() {
        val tree = MemTree(
            files = mapOf("上午/照片.jpg" to b("AAAAA"), "下午/照片.jpg" to b("BBBBB"), "唯一.txt" to b("x"), "其他/照片.jpg" to b("CCCCCC")),
            unknownSize = setOf()
        )
        val scan = FolderWalker.scan(tree, "", "相册")
        val amb = NativeFolderPick.ambiguousIndices(scan).map { scan.files[it].relPath }.toSet()
        assertEquals(setOf("上午/照片.jpg", "下午/照片.jpg"), amb)
        try {
            NativeFolderPick.manifest("tok", scan, "req-1")
            fail("ambiguous rows without digests must not produce a manifest")
        } catch (_: IllegalArgumentException) {
        }
        val digests = NativeFolderPick.ambiguousIndices(scan).associateWith { NativeFolderPick.sha256Hex(tree.open(scan.files[it].handle)!!) }
        val m = NativeFolderPick.manifest("tok", scan, "req-1", digests)
        assertEquals("req-1", m.getString("requestId"))
        val rows = m.getJSONArray("files")
        val byPath = (0 until rows.length()).associate { rows.getJSONObject(it).getString("path") to rows.getJSONObject(it) }
        assertEquals(64, byPath["相册/上午/照片.jpg"]!!.getString("sha256").length)
        assertEquals(NativeFolderPick.sha256Hex(ByteArrayInputStream(b("AAAAA"))), byPath["相册/上午/照片.jpg"]!!.getString("sha256"))
        assertFalse(byPath["相册/唯一.txt"]!!.has("sha256"))
        assertFalse(byPath["相册/其他/照片.jpg"]!!.has("sha256"))
        // SHA-256 已知值
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", NativeFolderPick.sha256Hex(ByteArrayInputStream(b("abc"))))
        // 大小未知的同名文件与任何同名文件都算分不清
        val unk = MemTree(files = mapOf("a/x.bin" to b("1"), "b/x.bin" to b("22")), unknownSize = setOf("a/x.bin"))
        val us = FolderWalker.scan(unk, "", "R")
        assertEquals(2, NativeFolderPick.ambiguousIndices(us).size)
        // 失败 / 取消 / 忙碌的回报都带上这次选择的 requestId
        val busy = NativeFolderPick.failure("正在读取上一个文件夹，请稍候", "req-9", busy = true)
        assertEquals("req-9", busy.getString("requestId"))
        assertTrue(busy.getBoolean("busy"))
        assertTrue(NativeFolderPick.failure("", "req-8", cancelled = true).getBoolean("cancelled"))
    }

    @Test
    fun tempPackIsDeletedOnlyAfterTheWorkerReallyExits() {
        val worker = TerminationAwareExecutor()
        val release = java.util.concurrent.CountDownLatch(1)
        val started = java.util.concurrent.CountDownLatch(1)
        val events = java.util.Collections.synchronizedList(ArrayList<String>())
        worker.execute {
            started.countDown()
            // 模拟卡在慢速读取上、不响应中断的打包线程
            while (true) {
                try {
                    release.await()
                    break
                } catch (_: InterruptedException) {
                }
            }
            events.add("worker-exit")
        }
        started.await()
        worker.shutdownNow()
        val deleted = java.util.concurrent.CountDownLatch(1)
        worker.onTerminated {
            events.add("delete")
            deleted.countDown()
        }
        // 等待超时也绝不提前删：线程还在跑
        assertFalse(deleted.await(300, java.util.concurrent.TimeUnit.MILLISECONDS))
        assertEquals(emptyList<String>(), events.toList())
        release.countDown()
        assertTrue(deleted.await(5, java.util.concurrent.TimeUnit.SECONDS))
        assertEquals(listOf("worker-exit", "delete"), events.toList())
        // 已终止后再登记：立即执行
        var late = false
        worker.onTerminated { late = true }
        assertTrue(late)
    }

    @Test
    fun packDirCleanerRetriesFailedDeletesAndNeverLeavesItsRoot() {
        val root = kotlin.io.path.createTempDirectory("pack-root").toFile()
        val outside = kotlin.io.path.createTempDirectory("outside").toFile()
        try {
            val s1 = File(root, "s1").apply { mkdirs(); File(this, "a.zip").writeText("z") }
            assertTrue(PackDirCleaner.delete(root, s1))
            assertFalse(s1.exists())

            val stuck = File(root, "stuck").apply { mkdirs(); File(this, "b.zip").writeText("z") }
            assertFalse(PackDirCleaner.delete(root, stuck) { false })
            assertTrue(File(root, PackDirCleaner.PENDING_FILE).readText().contains("stuck"))
            assertFalse("outside the root is never touched", PackDirCleaner.delete(root, outside))
            assertTrue(outside.exists())

            val fresh = File(root, "fresh").apply { mkdirs() }
            val old = File(root, "old").apply { mkdirs(); setLastModified(1_000L) }
            val now = System.currentTimeMillis()
            // 待清理清单里的目录不论新旧都重试；旧会话目录按年龄清理；新会话目录保留
            assertEquals(2, PackDirCleaner.sweep(root, now, 6L * 60 * 60 * 1000))
            assertFalse(stuck.exists())
            assertFalse(old.exists())
            assertTrue(fresh.exists())
            assertFalse(File(root, PackDirCleaner.PENDING_FILE).exists())

            // 清扫时也删不掉的旧目录：记账，下次再试
            fresh.deleteRecursively()
            val locked = File(root, "locked").apply { mkdirs(); setLastModified(1_000L) }
            assertEquals(0, PackDirCleaner.sweep(root, now, 1L) { it != locked && it.deleteRecursively() })
            assertTrue(File(root, PackDirCleaner.PENDING_FILE).readText().contains("locked"))
            assertEquals(1, PackDirCleaner.sweep(root, now, 1L))
        } finally {
            root.deleteRecursively()
            outside.deleteRecursively()
        }
    }
}
