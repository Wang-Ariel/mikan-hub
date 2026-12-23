package org.orangehub.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 复审 f592328..a16ee1a 的回归用例（修前红 / 修后绿）：
 * P1-1 延迟回调的焦点 / 销毁保护，P1-2 预览只读不重新登记，P1-3 UTF-8 / JSON 字节上限，
 * P2-4 URI 查询离开主线程，P2-5 整批 50 项上限，P2-6 敏感剪贴板隐藏文件名，P2-7 混合条目与单项 MIME。
 */
class DropClipReviewFixesTest {

    private val own = "org.orangehub.app.fileprovider"
    private val serverJsonLimit = 256 * 1024

    private fun clip(vararg items: ClipRawItem, mimes: List<String> = listOf("text/plain"), sensitive: Boolean = false) =
        DropClipParser.fromClipboard(ClipSnapshot(mimes, items.toList(), sensitive), own)

    private fun ready(r: DropClipResult): DropClipPreview {
        assertTrue("expected Ready but was $r", r is DropClipResult.Ready)
        return (r as DropClipResult.Ready).preview
    }

    private fun sentText(p: DropClipPreview): String = p.batch.items.filterIsInstance<DropShareItem.Text>().single().text

    /** 与 DropApi.sendText 相同的请求体（org.json 序列化后的 UTF-8 字节）。 */
    private fun requestBytes(text: String): Int =
        JSONObject().put("fromDeviceId", "and-" + "0".repeat(32)).put("text", text)
            .put("toUserId", "u".repeat(36)).put("toDeviceId", "and-" + "f".repeat(32))
            .toString().toByteArray(Charsets.UTF_8).size

    private fun textBytes(text: String): Int = JSONObject().put("text", text).toString().toByteArray(Charsets.UTF_8).size - "{\"text\":\"\"}".length

    // ---------- P1-3：中文 UTF-8 字节与 Express 256 KiB JSON 上限 ----------

    @Test
    fun p13_hundredThousandChineseCharsAreCutBelowServerJsonLimit() {
        val p = ready(clip(ClipRawItem(text = "橙".repeat(DropLimits.MAX_TEXT_CHARS))))
        val t = sentText(p)
        assertTrue("request ${requestBytes(t)} B must stay below 256 KiB", requestBytes(t) < serverJsonLimit)
        assertTrue(textBytes(t) <= DropLimits.MAX_TEXT_JSON_BYTES)
        assertTrue(t.length < DropLimits.MAX_TEXT_CHARS)
        assertTrue(p.notices.any { it.contains("200 KB") && it.contains("只会发送前 ${t.length} 字") })
    }

    @Test
    fun p13_asciiAtCharLimitFitsWithoutNotice() {
        val p = ready(clip(ClipRawItem(text = "x".repeat(DropLimits.MAX_TEXT_CHARS))))
        assertEquals(DropLimits.MAX_TEXT_CHARS, sentText(p).length)
        assertTrue(p.notices.isEmpty())
        assertTrue(requestBytes(sentText(p)) < serverJsonLimit)
    }

    @Test
    fun p13_jsonEscapingOfControlCharactersIsBudgeted() {
        val p = ready(clip(ClipRawItem(text = "a" + "\u0001".repeat(50_000) + "b")))
        val t = sentText(p)
        assertTrue("escaped ${textBytes(t)} B", textBytes(t) <= DropLimits.MAX_TEXT_JSON_BYTES)
        assertTrue(requestBytes(t) < serverJsonLimit)
        assertTrue(p.notices.any { it.contains("200 KB") })
    }

    @Test
    fun p13_byteCutNeverSplitsSurrogatePairs() {
        val src = "橙".repeat(60_001) + "🍊".repeat(10_000)
        val p = ready(clip(ClipRawItem(text = src)))
        val t = sentText(p)
        assertTrue(textBytes(t) <= DropLimits.MAX_TEXT_JSON_BYTES)
        assertFalse(Character.isHighSurrogate(t.last()))
        assertTrue(src.startsWith(t))
        assertEquals(60_001 + 6_199 * 2, t.length)
    }

    @Test
    fun p13_processTextIsBudgetedToo() {
        val p = ready(DropClipParser.fromProcessText("中".repeat(90_000)))
        assertTrue(requestBytes(sentText(p)) < serverJsonLimit)
    }

    @Test
    fun p13_shareMenuRejectsTextThatWouldTrigger413() {
        val b = DropShareParser.parse(ShareInput(DropShareParser.ACTION_SEND, "text/plain", listOf("文".repeat(90_000)), null, emptyList()))
        assertTrue(b.isEmpty)
        assertTrue(b.rejected.single().reason.contains("200 KB"))
        val ok = DropShareParser.parse(ShareInput(DropShareParser.ACTION_SEND, "text/plain", listOf("文".repeat(60_000)), null, emptyList()))
        assertEquals(1, ok.textCount)
    }

    // ---------- P2-5：含文字在内整批不超过 50 项 ----------

    @Test
    fun p25_fiftyImagesPlusTextNeverExceedFiftyItems() {
        val imgs = (1..50).map { ClipRawItem(uri = "content://com.example.gallery/img/$it", uriMime = "image/png", uriName = "p$it.png", uriSize = 10) }
        val p = ready(clip(*(imgs + ClipRawItem(text = "这些图")).toTypedArray(), mimes = listOf("image/png", "text/plain")))
        assertEquals(DropLimits.MAX_ITEMS_PER_SHARE, p.batch.items.size)
        assertEquals("这些图", sentText(p))
        assertEquals(1, p.batch.rejected.size)
        assertTrue(p.notices.any { it.contains("一次最多发送 ${DropLimits.MAX_ITEMS_PER_SHARE} 项") })
    }

    // ---------- P2-6：敏感剪贴板不暴露文件名 ----------

    @Test
    fun p26_sensitiveClipNeverRevealsFileNames() {
        val p = ready(
            clip(
                ClipRawItem(text = "pw-123456"),
                ClipRawItem(uri = "content://com.example.docs/f/1", uriMime = "application/pdf", uriName = "工资单-2026.pdf"),
                ClipRawItem(uri = "content://com.example.gallery/img/2", uriMime = "image/png", uriName = "身份证正面.png", uriSize = 50L * 1024 * 1024 + 1),
                mimes = listOf("text/plain", "application/pdf", "image/png"),
                sensitive = true
            )
        )
        val visible = p.notices.joinToString() + p.previewText + p.badge + p.batch.rejected.joinToString { it.name + it.reason }
        assertFalse(visible, visible.contains("工资单"))
        assertFalse(visible, visible.contains("身份证"))
        val only = clip(ClipRawItem(uri = "content://com.example.docs/f/1", uriMime = "application/pdf", uriName = "工资单-2026.pdf"), sensitive = true)
        assertFalse((only as DropClipResult.Unsupported).message.contains("工资单"))
    }

    // ---------- P2-7：单项同时含文字与 URI、单项缺 MIME ----------

    @Test
    fun p27_itemWithTextAndImageUriSendsBoth() {
        val p = ready(
            clip(
                ClipRawItem(text = "看看这张", uri = "content://com.example.gallery/img/9", uriMime = "image/jpeg", uriName = "a.jpg", uriSize = 100),
                mimes = listOf("text/plain", "image/jpeg")
            )
        )
        assertEquals(2, p.batch.items.size)
        assertEquals("看看这张", sentText(p))
        assertEquals(ClipKind.MIXED, p.kind)
    }

    @Test
    fun p27_textThatIsJustTheUriIsNotSentTwice() {
        val uri = "content://com.example.gallery/img/9"
        val p = ready(clip(ClipRawItem(text = uri, uri = uri, uriMime = "image/jpeg", uriName = "a.jpg", uriSize = 100), mimes = listOf("image/jpeg")))
        assertEquals(1, p.batch.items.size)
        assertTrue(p.batch.items.single() is DropShareItem.File)
    }

    @Test
    fun p27_itemWithTextAndUnsupportedUriReportsTheSkip() {
        val p = ready(
            clip(
                ClipRawItem(text = "附件说明", uri = "content://com.example.docs/f/3", uriMime = "application/zip", uriName = "a.zip"),
                mimes = listOf("text/plain", "application/zip")
            )
        )
        assertEquals("附件说明", sentText(p))
        assertEquals(1, p.batch.rejected.size)
        assertTrue(p.notices.single().contains("a.zip"))
    }

    @Test
    fun p27_missingItemMimeDoesNotBorrowGlobalImageMime() {
        val p = ready(
            clip(
                ClipRawItem(uri = "content://com.example.docs/f/4", uriName = "unknown.bin"),
                ClipRawItem(text = "备注"),
                mimes = listOf("image/png", "text/plain")
            )
        )
        assertEquals("备注", sentText(p))
        assertTrue(p.batch.items.none { it is DropShareItem.File })
        assertTrue(p.notices.single().contains("unknown.bin"))
        // 只有一项且剪贴板描述全是图片类型时，才可用描述里的 MIME
        val single = ready(clip(ClipRawItem(uri = "content://com.example.gallery/img/7"), mimes = listOf("image/jpeg")))
        assertEquals("image/jpeg", (single.batch.items.single() as DropShareItem.File).stream.mimeType)
    }

    // ---------- 源码契约：P1-1 / P1-2 / P2-4 ----------

    private fun src(name: String): String {
        val rel = "src/main/java/org/orangehub/app/$name"
        val f = listOf(File(rel), File("app/$rel"), File("android/app/$rel")).first { it.isFile }
        return f.readText()
    }

    private fun body(source: String, signature: String): String {
        val start = source.indexOf(signature)
        assertTrue("missing $signature", start >= 0)
        var depth = 0
        var i = source.indexOf('{', start)
        val open = i
        while (i < source.length) {
            when (source[i]) {
                '{' -> depth++
                '}' -> if (--depth == 0) return source.substring(open, i + 1)
            }
            i++
        }
        throw AssertionError("unbalanced $signature")
    }

    @Test
    fun p11_delayedCallbacksAreFocusAndLifecycleGuarded() {
        val act = src("DropClipActivity.kt")
        val destroy = body(act, "override fun onDestroy()")
        assertTrue(destroy.contains("removeCallbacks(closeRunnable)"))
        assertTrue(destroy.contains("clipRead.cancel()"))
        assertTrue(body(act, "override fun onWindowFocusChanged(hasFocus: Boolean)").contains("clipRead.onFocusChanged(hasFocus)"))
        assertTrue(act.contains("hasWindowFocus() && !isFinishing && !isDestroyed"))
        assertFalse("no anonymous delayed lambdas left", Regex("postDelayed\\(\\{").containsMatchIn(act))

        val share = src("DropShareActivity.kt")
        assertTrue(body(share, "protected fun submitIo(").contains("DropIo.submit(io, task)"))
        assertFalse("background work only through submitIo", Regex("\\bio\\.execute\\b").containsMatchIn(share))
        assertTrue(body(src("DropSendFlow.kt"), "fun submit(executor: ExecutorService").contains("RejectedExecutionException"))
    }

    @Test
    fun p12_previewTargetLoadIsReadOnlyAndRegistrationWaitsForSend() {
        val share = src("DropShareActivity.kt")
        val load = body(share, "protected fun loadTargets()")
        assertFalse(load.contains("ensureRegistered"))
        assertFalse(load.contains("register("))
        assertTrue(load.contains("DropSendFlow.loadTargets("))
        assertTrue(body(share, "protected fun send(row: DropTargetRow").contains("DropSendFlow.send("))
    }

    @Test
    fun p28_lastTargetIsNotSavedBeforeDelivery() {
        val send = body(src("DropShareActivity.kt"), "protected fun send(row: DropTargetRow")
        assertFalse("send() must not remember the target before anything is delivered", send.contains("setLastTarget"))
        val flowSrc = src("DropSendFlow.kt")
        val flow = flowSrc.substring(flowSrc.indexOf("    fun send("))
        val save = flow.indexOf("gw.saveLastTarget(")
        assertTrue(save > flow.indexOf("for ((idx, item) in items.withIndex())"))
        assertTrue(flow.contains("if (ok > 0) gw.saveLastTarget(row.target.key, gw.currentUserId())"))
    }

    @Test
    fun p24_uriMetadataQueriesRunOffTheMainThread() {
        val act = src("DropClipActivity.kt")
        val read = body(act, "private fun readClipboard(attempt: Int)")
        assertFalse(read.contains("contentResolver.query"))
        val bg = read.indexOf("submitIo {")
        assertTrue(bg > 0)
        assertTrue("URI metadata is described inside the background task", read.indexOf("describeUris(") > bg)
        assertTrue(body(act, "private fun describeUris(").contains("DropClipParser.MAX_CLIP_URIS"))
    }
}
