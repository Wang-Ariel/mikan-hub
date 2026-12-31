package org.orangehub.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * 「小橘传书」剪贴板与选字入口：剪贴板 / 选中文字解析（空、空白、超长、HTML、图片、不支持类型、敏感内容）、
 * 入口动作识别、磁贴在 API 34+ 与旧版上的启动方式，以及清单 / shortcuts.xml / Gradle 契约与分享入口回归。
 */
class DropClipContractTest {

    private val mb = 1024L * 1024
    private val own = "org.orangehub.app.fileprovider"

    private fun clip(vararg items: ClipRawItem, mimes: List<String> = listOf("text/plain"), sensitive: Boolean = false) =
        DropClipParser.fromClipboard(ClipSnapshot(mimes, items.toList(), sensitive), own)

    private fun ready(r: DropClipResult): DropClipPreview {
        assertTrue("expected Ready but was $r", r is DropClipResult.Ready)
        return (r as DropClipResult.Ready).preview
    }

    private fun onlyText(p: DropClipPreview): String {
        assertEquals(1, p.batch.items.size)
        return (p.batch.items[0] as DropShareItem.Text).text
    }

    // ---------- 入口识别与磁贴启动 ----------

    @Test
    fun entryActionsMapToClipboardOrProcessTextOnly() {
        assertEquals(DropClipEntry.CLIPBOARD, DropClipEntries.entryFor("org.orangehub.app.action.DROP_CLIPBOARD"))
        assertEquals(DropClipEntry.PROCESS_TEXT, DropClipEntries.entryFor("android.intent.action.PROCESS_TEXT"))
        assertNull(DropClipEntries.entryFor(DropShareParser.ACTION_SEND))
        assertNull(DropClipEntries.entryFor(DropShareParser.ACTION_SEND_MULTIPLE))
        assertNull(DropClipEntries.entryFor("android.intent.action.MAIN"))
        assertNull(DropClipEntries.entryFor(null))
    }

    @Test
    fun tileUsesPendingIntentFromApi34AndIntentBefore() {
        assertEquals(34, DropTileLaunch.PENDING_INTENT_MIN_SDK)
        for (sdk in 26..33) assertFalse("API $sdk", DropTileLaunch.usesPendingIntent(sdk))
        for (sdk in 34..36) assertTrue("API $sdk", DropTileLaunch.usesPendingIntent(sdk))
    }

    // ---------- 选字浮窗 PROCESS_TEXT ----------

    @Test
    fun processTextBecomesOneTextItemWithPreview() {
        val p = ready(DropClipParser.fromProcessText("  明天下午三点 楼下见\r\n带上钥匙  "))
        assertEquals("明天下午三点 楼下见\n带上钥匙", onlyText(p))
        assertEquals(ClipKind.TEXT, p.kind)
        assertEquals("文字 · 15 字", p.badge)
        assertEquals("明天下午三点 楼下见\n带上钥匙", p.previewText)
        assertTrue(p.notices.isEmpty())
        assertFalse(p.sensitive)
    }

    @Test
    fun processTextNullOrBlankIsEmptyNotSent() {
        assertEquals(DropClipResult.Empty(DropClipParser.EMPTY_SELECTION), DropClipParser.fromProcessText(null))
        assertEquals(DropClipResult.Empty(DropClipParser.EMPTY_SELECTION), DropClipParser.fromProcessText(""))
        assertEquals(DropClipResult.Empty(DropClipParser.EMPTY_SELECTION), DropClipParser.fromProcessText(" \n\t　 "))
    }

    @Test
    fun processTextSingleUrlIsLink() {
        val p = ready(DropClipParser.fromProcessText("https://example.com/a?b=1"))
        assertEquals(ClipKind.LINK, p.kind)
        assertEquals("链接", p.badge)
        assertEquals("https://example.com/a?b=1", onlyText(p))
    }

    // ---------- 剪贴板：空 / 空白 ----------

    @Test
    fun emptyClipboardIsFriendlyEmpty() {
        assertEquals(DropClipResult.Empty(DropClipParser.EMPTY_CLIPBOARD), DropClipParser.fromClipboard(null, own))
        assertEquals(DropClipResult.Empty(DropClipParser.EMPTY_CLIPBOARD), DropClipParser.fromClipboard(ClipSnapshot(emptyList(), emptyList()), own))
    }

    @Test
    fun whitespaceOnlyClipboardIsBlankNotSent() {
        assertEquals(DropClipResult.Empty(DropClipParser.BLANK_CLIPBOARD), clip(ClipRawItem(text = "   \n ")))
        assertEquals(DropClipResult.Empty(DropClipParser.BLANK_CLIPBOARD), clip(ClipRawItem(text = " ", html = "<p> &nbsp; </p>")))
    }

    // ---------- 剪贴板：文字 / 链接 / HTML ----------

    @Test
    fun wechatPlainTextIsSentAsIs() {
        val p = ready(clip(ClipRawItem(text = "晚上 7 点吃饭，地址发你了 👍")))
        assertEquals("晚上 7 点吃饭，地址发你了 👍", onlyText(p))
        assertEquals("文字 · 16 字", p.badge)
    }

    @Test
    fun plainTextIsPreferredOverHtml() {
        val p = ready(clip(ClipRawItem(text = "纯文字", html = "<b>富文本</b>"), mimes = listOf("text/plain", "text/html")))
        assertEquals("纯文字", onlyText(p))
        assertEquals(ClipKind.TEXT, p.kind)
    }

    @Test
    fun htmlOnlyClipboardIsConvertedToReadableText() {
        val html = "<html><head><style>p{color:red}</style><title>t</title></head><body>" +
            "<script>alert(1)</script><!-- hidden --><h1>标题</h1><p>第一段&nbsp;&amp;&nbsp;说明</p>" +
            "<ul><li>苹果</li><li>橙子 &lt;3&gt;</li></ul>第二行<br/>第三行 &#x1F34A; &#26228;</body></html>"
        val p = ready(clip(ClipRawItem(html = html), mimes = listOf("text/html")))
        assertEquals("标题\n第一段 & 说明\n\n苹果\n橙子 <3>\n第二行\n第三行 🍊 晴", onlyText(p))
        assertEquals(ClipKind.HTML_TEXT, p.kind)
        assertTrue(p.badge.startsWith("网页文字 · "))
        assertFalse(onlyText(p).contains("alert"))
        assertFalse(onlyText(p).contains("color"))
        assertFalse(onlyText(p).contains("hidden"))
    }

    @Test
    fun entityDecodingIsSinglePass() {
        assertEquals("&lt;b&gt;", DropClipParser.decodeEntities("&amp;lt;b&amp;gt;"))
        assertEquals("a&unknown;b", DropClipParser.decodeEntities("a&unknown;b"))
        assertEquals("�", DropClipParser.decodeEntities("&#xD800;"))
    }

    @Test
    fun overlongTextIsTruncatedToServerLimitWithNotice() {
        val big = "o".repeat(DropLimits.MAX_TEXT_CHARS + 25)
        val p = ready(clip(ClipRawItem(text = big)))
        assertEquals(DropLimits.MAX_TEXT_CHARS, onlyText(p).length)
        assertEquals(1, p.notices.size)
        assertTrue(p.notices[0].contains("${DropLimits.MAX_TEXT_CHARS + 25}"))
        assertTrue(p.notices[0].contains("只会发送前 ${DropLimits.MAX_TEXT_CHARS} 字"))
        assertTrue(p.previewText.endsWith("…"))
        assertTrue(p.previewText.length <= DropClipParser.PREVIEW_CHARS + 1)
    }

    @Test
    fun exactlyAtLimitIsNotTruncated() {
        val p = ready(clip(ClipRawItem(text = "x".repeat(DropLimits.MAX_TEXT_CHARS))))
        assertEquals(DropLimits.MAX_TEXT_CHARS, onlyText(p).length)
        assertTrue(p.notices.isEmpty())
    }

    @Test
    fun truncationNeverSplitsSurrogatePairs() {
        val s = "a".repeat(9) + "🍊🍊"
        assertEquals("a".repeat(9), DropClipParser.truncateUtf16(s, 10))
        assertEquals("a".repeat(9) + "🍊", DropClipParser.truncateUtf16(s, 11))
        val p = ready(clip(ClipRawItem(text = "a".repeat(DropLimits.MAX_TEXT_CHARS - 1) + "🍊")))
        val sent = onlyText(p)
        assertEquals(DropLimits.MAX_TEXT_CHARS - 1, sent.length)
        assertFalse(Character.isHighSurrogate(sent.last()))
    }

    @Test
    fun multipleTextItemsAreJoinedIntoOneMessage() {
        val p = ready(clip(ClipRawItem(text = "第一段"), ClipRawItem(text = " "), ClipRawItem(text = "第二段")))
        assertEquals("第一段\n第二段", onlyText(p))
    }

    // ---------- 剪贴板：图片与不支持的类型 ----------

    @Test
    fun clipboardImageUriIsSentAsFile() {
        val p = ready(
            clip(
                ClipRawItem(uri = "content://com.example.gallery/img/42", uriMime = "image/png", uriName = "截图.png", uriSize = 2 * mb),
                mimes = listOf("image/png")
            )
        )
        val f = p.batch.items.single() as DropShareItem.File
        assertEquals(SharedStream("content://com.example.gallery/img/42", "截图.png", "image/png", 2 * mb), f.stream)
        assertEquals(ClipKind.IMAGE, p.kind)
        assertEquals("图片 · 2.0 MB", p.badge)
        assertEquals("截图.png", p.previewText)
    }

    @Test
    fun imageMimeFallsBackToClipDescription() {
        val p = ready(clip(ClipRawItem(uri = "content://com.example.gallery/img/7"), mimes = listOf("image/jpeg")))
        val f = p.batch.items.single() as DropShareItem.File
        assertEquals("image/jpeg", f.stream.mimeType)
        assertEquals("剪贴板图片", f.stream.displayName)
        assertEquals("图片", p.badge)
    }

    @Test
    fun oversizedOrEmptyImageIsRejectedWithReason() {
        val big = clip(ClipRawItem(uri = "content://com.example.gallery/img/1", uriMime = "image/jpeg", uriName = "big.jpg", uriSize = 50 * mb + 1))
        assertTrue(big is DropClipResult.Unsupported)
        assertTrue((big as DropClipResult.Unsupported).message.contains("「big.jpg」超过 50 MB"))
        val empty = clip(ClipRawItem(uri = "content://com.example.gallery/img/2", uriMime = "image/jpeg", uriName = "e.jpg", uriSize = 0))
        assertTrue((empty as DropClipResult.Unsupported).message.contains("文件为空"))
        val edge = ready(clip(ClipRawItem(uri = "content://com.example.gallery/img/3", uriMime = "image/jpeg", uriName = "ok.jpg", uriSize = 50 * mb)))
        assertEquals(1, edge.batch.items.size)
    }

    @Test
    fun nonImageUriIsUnsupportedWithExplicitMime() {
        val r = clip(
            ClipRawItem(uri = "content://com.example.docs/file/9", uriMime = "application/pdf", uriName = "合同.pdf", uriSize = mb),
            mimes = listOf("application/pdf")
        )
        assertTrue(r is DropClipResult.Unsupported)
        val m = (r as DropClipResult.Unsupported).message
        assertTrue(m, m.contains("「合同.pdf」是 application/pdf 文件"))
        assertTrue(m, m.contains("系统「分享」"))
    }

    @Test
    fun fileSchemeAndOwnProviderAreRefused() {
        val file = clip(ClipRawItem(uri = "file:///data/data/org.orangehub.app/shared_prefs/x.xml", uriMime = "image/png"))
        assertTrue((file as DropClipResult.Unsupported).message.contains("不受支持的位置"))
        val mine = clip(ClipRawItem(uri = "content://$own/cache/a.png", uriMime = "image/png", uriSize = 10))
        assertTrue((mine as DropClipResult.Unsupported).message.contains("本应用自己的文件"))
    }

    @Test
    fun intentOnlyOrUnknownItemsAreUnsupportedNotSilentlyDropped() {
        val r = clip(ClipRawItem(hasIntent = true), mimes = listOf("text/vnd.android.intent"))
        assertTrue((r as DropClipResult.Unsupported).message.contains("应用内跳转"))
        val u = clip(ClipRawItem(), mimes = listOf("application/x-custom"))
        assertTrue((u as DropClipResult.Unsupported).message.contains("application/x-custom"))
    }

    @Test
    fun textAlongsideUnsupportedItemIsSentAndSkipIsReported() {
        val p = ready(
            clip(
                ClipRawItem(text = "附件说明"),
                ClipRawItem(uri = "content://com.example.docs/file/1", uriMime = "application/zip", uriName = "a.zip")
            )
        )
        assertEquals("附件说明", onlyText(p))
        assertEquals(1, p.batch.rejected.size)
        assertTrue(p.notices.single().startsWith("已跳过："))
        assertTrue(p.notices.single().contains("a.zip"))
    }

    @Test
    fun imageWithCaptionIsMixedAndDuplicateUrisCollapse() {
        val img = ClipRawItem(uri = "content://com.example.gallery/img/5", uriMime = "image/webp", uriName = "p.webp", uriSize = 1024)
        val p = ready(clip(img, img, ClipRawItem(text = "看看这个"), mimes = listOf("image/webp", "text/plain")))
        assertEquals(2, p.batch.items.size)
        assertTrue(p.batch.items[0] is DropShareItem.File)
        assertEquals(DropShareItem.Text("看看这个"), p.batch.items[1])
        assertEquals(ClipKind.MIXED, p.kind)
        assertEquals("图片 · 1.0 KB + 文字 · 4 字", p.badge)
    }

    // ---------- 防误发：敏感内容与验证码 ----------

    @Test
    fun sensitiveClipIsMaskedAndWarned() {
        val p = ready(clip(ClipRawItem(text = "hunter2-secret"), sensitive = true))
        assertTrue(p.sensitive)
        assertFalse(p.previewText.contains("hunter2"))
        assertTrue(p.previewText.contains("14 字，已隐藏"))
        assertTrue(p.notices.first().contains("标记为敏感"))
        assertEquals("hunter2-secret", onlyText(p))
    }

    @Test
    fun otpLikeTextGetsConfirmationWarningButIsShown() {
        val p = ready(clip(ClipRawItem(text = "482913")))
        assertEquals("482913", p.previewText)
        assertTrue(p.notices.first().contains("验证码"))
        assertTrue(ready(clip(ClipRawItem(text = "电话 482913"))).notices.isEmpty())
    }

    // ---------- 分享入口回归：剪贴板动作不会被 ACTION_SEND 解析器接收，反之亦然 ----------

    @Test
    fun shareParserStillHandlesSendAndIgnoresClipActions() {
        val send = DropShareParser.parse(ShareInput(DropShareParser.ACTION_SEND, "text/plain", listOf("hello"), null, emptyList()))
        assertEquals(listOf(DropShareItem.Text("hello")), send.items)
        val multi = DropShareParser.parse(
            ShareInput(DropShareParser.ACTION_SEND_MULTIPLE, "image/*", emptyList(), null, listOf(SharedStream("content://m/1", "a.jpg", "image/jpeg", 10)))
        )
        assertEquals(1, multi.fileCount)
        for (a in listOf(DropClipEntries.ACTION_PROCESS_TEXT, DropClipEntries.ACTION_DROP_CLIPBOARD)) {
            assertTrue(DropShareParser.parse(ShareInput(a, "text/plain", listOf("x"), null, emptyList())).isEmpty)
        }
    }

    // ---------- 清单 / shortcuts.xml / Gradle / 源码契约 ----------

    private fun moduleFile(rel: String): File =
        listOf(File(rel), File("app/$rel"), File("android/app/$rel")).firstOrNull { it.isFile }
            ?: throw AssertionError("cannot find $rel from ${File(".").absolutePath}")

    private fun xml(rel: String): Element =
        DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder().parse(moduleFile(rel)).documentElement

    private val androidNs = "http://schemas.android.com/apk/res/android"

    private fun Element.a(name: String): String = getAttributeNS(androidNs, name)

    private fun Element.children(tag: String): List<Element> {
        val nl = getElementsByTagName(tag)
        return (0 until nl.length).map { nl.item(it) as Element }
    }

    private fun Element.filters(): List<Pair<Set<String>, Set<String>>> = children("intent-filter").map { f ->
        f.children("action").map { it.a("name") }.toSet() to f.children("data").map { it.a("mimeType") }.toSet()
    }

    private fun component(root: Element, tag: String, name: String): Element =
        root.children(tag).firstOrNull { it.a("name") == name } ?: throw AssertionError("$tag $name missing in manifest")

    @Test
    fun manifestDeclaresAllThreeNativeEntriesAndKeepsShareEntry() {
        val m = xml("src/main/AndroidManifest.xml")

        val clipActivity = component(m, "activity", ".DropClipActivity")
        assertEquals("true", clipActivity.a("exported"))
        assertEquals("@string/drop_share_label", clipActivity.a("label"))
        assertEquals("@style/Theme.OrangeHub.DropSheet", clipActivity.a("theme"))
        assertEquals("true", clipActivity.a("excludeFromRecents"))
        assertEquals("", clipActivity.a("taskAffinity"))
        assertEquals(listOf(setOf("android.intent.action.PROCESS_TEXT") to setOf("text/plain")), clipActivity.filters())

        val tile = component(m, "service", ".DropClipTileService")
        assertEquals("true", tile.a("exported"))
        assertEquals("android.permission.BIND_QUICK_SETTINGS_TILE", tile.a("permission"))
        assertEquals("@string/drop_tile_label", tile.a("label"))
        assertEquals("@drawable/ic_tile_drop", tile.a("icon"))
        assertEquals(setOf("android.service.quicksettings.action.QS_TILE"), tile.filters().single().first)

        val launcher = m.children("activity-alias").single()
        val shortcutsMeta = launcher.children("meta-data").single { it.a("name") == "android.app.shortcuts" }
        assertEquals("@xml/shortcuts", shortcutsMeta.a("resource"))

        // 回归：系统分享菜单「小橘传书」仍接收 SEND / SEND_MULTIPLE
        val share = component(m, "activity", ".DropShareActivity")
        val shareActions = share.filters().flatMap { it.first }.toSet()
        assertEquals(setOf("android.intent.action.SEND", "android.intent.action.SEND_MULTIPLE"), shareActions)
        assertTrue(share.filters().all { "*/*" in it.second })
        // 剪贴板 / 选字入口不抢分享菜单
        assertTrue(clipActivity.filters().none { "android.intent.action.SEND" in it.first || "android.intent.action.SEND_MULTIPLE" in it.first })
        // 传文件夹入口只由快捷方式显式启动：不声明任何 intent-filter，不进分享菜单
        val folderActivity = component(m, "activity", ".DropFolderActivity")
        assertTrue(folderActivity.filters().isEmpty())
        assertEquals("@style/Theme.OrangeHub.DropSheet", folderActivity.a("theme"))
        assertEquals("true", folderActivity.a("excludeFromRecents"))
    }

    @Test
    fun shortcutsXmlTargetsClipActivityWithSharedAction() {
        val s = xml("src/main/res/xml/shortcuts.xml")
        val shortcut = s.children("shortcut").single { it.a("shortcutId") == "drop_clipboard" }
        assertEquals("@string/drop_shortcut_clip_short", shortcut.a("shortcutShortLabel"))
        assertEquals("@string/drop_shortcut_clip_long", shortcut.a("shortcutLongLabel"))
        assertEquals("@drawable/ic_shortcut_clip", shortcut.a("icon"))
        val intent = shortcut.children("intent").single()
        assertEquals(DropClipEntries.ACTION_DROP_CLIPBOARD, intent.a("action"))
        assertEquals("org.orangehub.app.DropClipActivity", intent.a("targetClass"))
        assertEquals("@string/drop_shortcut_target_package", intent.a("targetPackage"))
        assertEquals(DropClipEntry.CLIPBOARD, DropClipEntries.entryFor(intent.a("action")))

        // 「传文件夹」快捷方式：显式指向 DropFolderActivity，与剪贴板入口互不干扰
        val folder = s.children("shortcut").single { it.a("shortcutId") == "drop_folder" }
        assertEquals("@string/drop_shortcut_folder_short", folder.a("shortcutShortLabel"))
        assertEquals("@string/drop_shortcut_folder_long", folder.a("shortcutLongLabel"))
        assertEquals("@drawable/ic_shortcut_folder", folder.a("icon"))
        val folderIntent = folder.children("intent").single()
        assertEquals(DropFolderActivity.ACTION_DROP_FOLDER, folderIntent.a("action"))
        assertEquals("org.orangehub.app.DropFolderActivity", folderIntent.a("targetClass"))
        assertEquals("@string/drop_shortcut_target_package", folderIntent.a("targetPackage"))
        assertNull(DropClipEntries.entryFor(folderIntent.a("action")))
        assertEquals(2, s.children("shortcut").size)
    }

    @Test
    fun gradleVersionAndShortcutPackageWiring() {
        val g = moduleFile("build.gradle.kts").readText()
        assertTrue(g.contains("val baseVersionCode = 6\n") || g.contains("val baseVersionCode = 6\r\n"))
        assertTrue(g.contains("versionName = \"0.1.5\""))
        assertTrue(g.contains("resValue(\"string\", \"drop_shortcut_target_package\", appId)"))
        assertTrue(g.contains("namespace = \"org.orangehub.app\""))
        val strings = moduleFile("src/main/res/values/strings.xml").readText()
        for (k in listOf("drop_tile_label", "drop_tile_subtitle", "drop_tile_description", "drop_shortcut_clip_short", "drop_shortcut_clip_long", "drop_shortcut_clip_disabled",
            "drop_shortcut_folder_short", "drop_shortcut_folder_long", "drop_shortcut_folder_disabled")) {
            assertTrue(k, strings.contains("name=\"$k\""))
        }
        assertFalse(strings.contains("name=\"drop_shortcut_target_package\""))
        for (d in listOf("ic_tile_drop.xml", "ic_shortcut_clip.xml", "ic_shortcut_clip_foreground.xml", "ic_shortcut_folder.xml", "ic_shortcut_folder_foreground.xml")) {
            assertTrue(d, moduleFile("src/main/res/drawable/$d").isFile)
        }
    }

    @Test
    fun sourcesReadClipboardOnlyAfterFocusAndLaunchTileCorrectly() {
        val dir = "src/main/java/org/orangehub/app"
        val tile = moduleFile("$dir/DropClipTileService.kt").readText()
        assertTrue(tile.contains("class DropClipTileService : TileService()"))
        assertTrue(tile.contains("Build.VERSION.SDK_INT >= DropTileLaunch.PENDING_INTENT_MIN_SDK"))
        assertTrue(tile.contains("PendingIntent.FLAG_IMMUTABLE"))
        assertTrue(tile.contains("startActivityAndCollapse(pi)"))
        assertTrue(tile.contains("startActivityAndCollapse(intent)"))
        assertTrue(tile.contains("unlockAndRun"))
        assertFalse("tile must not read the clipboard in the background", tile.contains("ClipboardManager") || tile.contains("primaryClip"))

        val act = moduleFile("$dir/DropClipActivity.kt").readText()
        assertTrue(act.contains("class DropClipActivity : DropShareActivity()"))
        val focus = act.indexOf("override fun onWindowFocusChanged(hasFocus: Boolean)")
        assertTrue(focus > 0)
        assertEquals("primaryClip is read in exactly one place", 1, Regex("\\.primaryClip").findAll(act).count())
        val onCreateRegion = act.substring(act.indexOf("override fun onSheetReady()"), focus)
        assertFalse("clipboard must not be read before window focus", onCreateRegion.contains("primaryClip") || onCreateRegion.contains("readClipboard("))
        assertTrue(act.contains("Intent.EXTRA_PROCESS_TEXT"))
        assertFalse("PROCESS_TEXT must never write back to the source app", act.contains("setResult("))

        val share = moduleFile("$dir/DropShareActivity.kt").readText()
        assertTrue(share.contains("open class DropShareActivity : Activity()"))
        assertTrue(share.contains("val input = readShareInput(intent)") && share.contains("startWithBatch(DropShareParser.parse(input))"))
    }

    @Test
    fun clipEntryLabelIsXiaojuChuanshu() {
        assertNotNull(DropBrand.NAME)
        assertEquals("小橘传书", DropBrand.NAME)
    }
}
