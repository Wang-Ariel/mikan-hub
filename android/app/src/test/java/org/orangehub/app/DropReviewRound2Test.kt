package org.orangehub.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.lang.reflect.Proxy

/**
 * 二轮复审（22d0157）回归，修前红 / 修后绿：
 * P1 敏感批次失败提示不回显底层 e.message；P2-2 同值 https 链接不丢；P2-4 分享入口登记失败仍给登录 / 重试；
 * P2-1 重试只重发暂时性失败项；P2-3 上次目标按账号 meId 校验。
 * 网关用 java.lang.reflect.Proxy 构造，便于同一份用例在接口变化前后都能编译运行。
 */
class DropReviewRound2Test {

    private val row = DropTargetRow(DropTarget.Device("u1", "pc"), "我的电脑", "Windows", true, false, false)

    private fun gateway(handler: (String, Array<Any?>) -> Any?): DropGateway =
        Proxy.newProxyInstance(DropGateway::class.java.classLoader, arrayOf(DropGateway::class.java)) { _, m, args ->
            val a = args ?: emptyArray()
            when (m.name) {
                "hasSession" -> true
                "isRemovedRemotely" -> false
                "ensureRegistered", "localDeviceId" -> "and-local"
                "toString" -> "FakeGateway"
                "hashCode" -> 0
                "equals" -> false
                else -> handler(m.name, a)
            }
        } as DropGateway

    // ---------- P1：敏感批次失败提示 ----------

    private val secretPath = "/storage/emulated/0/Download/工资单-2026.pdf"
    private val secretUri = "content://com.example.docs/document/工资单-2026.pdf"

    @Test
    fun p1_maskedBatchNeverEchoesUnderlyingExceptionMessages() {
        val gw = gateway { name, _ ->
            when (name) {
                "sendFile" -> throw FileNotFoundException("$secretPath: open failed: ENOENT ($secretUri)")
                "sendText" -> throw IOException("unexpected end of stream on $secretUri")
                else -> null
            }
        }
        val file = DropShareItem.File(SharedStream(secretUri, "工资单-2026.pdf", "image/png", 10))
        val o = DropSendFlow.send(gw, row, listOf(file, DropShareItem.Text("口令")), maskLabels = true)
        assertEquals(0, o.sent)
        assertEquals(2, o.failures.size)
        val shown = o.failures.joinToString("；") + DropSendSummary.message(row.title, o.sent, o.failures, o.notSentAfterAuthLoss)
        for (leak in listOf("工资单", "/storage", "content://", "ENOENT", "end of stream")) {
            assertFalse("masked failure text leaks '$leak': $shown", shown.contains(leak))
        }
        assertTrue(shown, o.failures[0].contains("读取失败"))
        assertTrue(shown, o.failures[1].contains("网络失败"))
    }

    @Test
    fun p1_maskedHttpFailuresUseControlledCategories() {
        val gw = gateway { name, _ ->
            when (name) {
                "sendText" -> throw DropHttpException(413, "too_large", "body of $secretUri too large")
                else -> null
            }
        }
        val o = DropSendFlow.send(gw, row, listOf(DropShareItem.Text("x")), maskLabels = true)
        assertFalse(o.failures.single().contains("工资单"))
        assertTrue(o.failures.single().contains("请求超限"))
    }

    @Test
    fun p1_unmaskedBatchKeepsTheHelpfulReason() {
        val gw = gateway { name, _ -> if (name == "sendText") throw DropHttpException(400, "bad", "文字内容不能为空") else null }
        val o = DropSendFlow.send(gw, row, listOf(DropShareItem.Text("x")), maskLabels = false)
        assertTrue(o.failures.single().contains("文字内容不能为空"))
    }

    // ---------- P2-2：同值 https 链接 ----------

    @Test
    fun p22_sameValueHttpsTextAndUriStillSendsTheLink() {
        val r = DropClipParser.fromClipboard(
            ClipSnapshot(listOf("text/uri-list", "text/plain"), listOf(ClipRawItem(text = "https://example.com/", uri = "https://example.com/"))),
            "org.orangehub.app.fileprovider"
        )
        assertTrue("$r", r is DropClipResult.Ready)
        val p = (r as DropClipResult.Ready).preview
        assertEquals(listOf(DropShareItem.Text("https://example.com/")), p.batch.items)
        assertEquals(ClipKind.LINK, p.kind)
        assertTrue("a link sent as text needs no skip notice: ${p.notices}", p.notices.isEmpty())
    }

    @Test
    fun p22_sameValueContentImageIsStillDeduplicated() {
        val uri = "content://com.example.gallery/img/9"
        val r = DropClipParser.fromClipboard(
            ClipSnapshot(listOf("image/jpeg"), listOf(ClipRawItem(text = uri, uri = uri, uriMime = "image/jpeg", uriName = "a.jpg", uriSize = 100))),
            "org.orangehub.app.fileprovider"
        ) as DropClipResult.Ready
        assertEquals(1, r.preview.batch.items.size)
        assertTrue(r.preview.batch.items.single() is DropShareItem.File)
    }

    @Test
    fun p22_sameValueUnsupportedContentUriKeepsTextAndReportsSkip() {
        val uri = "content://com.example.docs/f/3"
        val r = DropClipParser.fromClipboard(
            ClipSnapshot(listOf("application/pdf"), listOf(ClipRawItem(text = uri, uri = uri, uriMime = "application/pdf", uriName = "a.pdf"))),
            "org.orangehub.app.fileprovider"
        ) as DropClipResult.Ready
        assertEquals(listOf(DropShareItem.Text(uri)), r.preview.batch.items)
        assertTrue(r.preview.notices.single().contains("a.pdf"))
    }

    // ---------- 源码契约：P2-4 分享入口登记失败不直接 Toast 关闭；P2-1 重试只带可重试项 ----------

    private fun src(name: String): String {
        val rel = "src/main/java/org/orangehub/app/$name"
        return listOf(File(rel), File("app/$rel"), File("android/app/$rel")).first { it.isFile }.readText()
    }

    private fun after(source: String, signature: String): String {
        val i = source.indexOf(signature)
        assertTrue("missing $signature", i >= 0)
        return source.substring(i, minOf(source.length, i + 1400))
    }

    @Test
    fun p24_shareSheetKeepsLoginAndRetryForRegistrationFailures() {
        val base = after(src("DropShareActivity.kt"), "protected open fun onSendFinished(")
        val firstFinish = base.indexOf("finish()")
        val handled = base.indexOf("outcome.registrationFailed")
        assertTrue("registration failures must be handled before the toast-and-close path", handled in 0 until firstFinish)
        assertTrue(base.contains("showSendFailure(row, outcome"))
        val helper = after(src("DropShareActivity.kt"), "protected fun showSendFailure(")
        assertTrue(helper.contains("showLoginPrompt()"))
        assertTrue(helper.contains("sheet.showError("))
        assertTrue(helper.contains("sheet.showFailure("))
    }

    @Test
    fun p21_retryResendsOnlyRetryableItems() {
        val share = src("DropShareActivity.kt")
        assertTrue(after(share, "protected fun showSendFailure(").contains("retryItems = outcome.retryItems"))
        val retry = after(share, "protected open fun onRetryRequested()")
        assertTrue(retry.contains("send(row, items)"))
        assertFalse("clip activity must not keep its own full-batch resend", src("DropClipActivity.kt").contains("failedRow"))
    }

    @Test
    fun p23_lastTargetIsScopedToTheDirectoryAccount() {
        val flow = after(src("DropSendFlow.kt"), "fun loadTargets(gw: DropGateway)")
        assertTrue(flow.contains("gw.lastTargetOwner() == dir.meId"))
    }
}
