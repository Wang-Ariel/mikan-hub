package org.orangehub.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executors

/**
 * 复审修复的单元行为：P1-1 焦点 / 销毁门控的延迟重试，P1-2 预览只读、发送时才登记，P1-3 413 与暂时性失败分开、
 * JSON 字节预算，P2-8 上次目标只在送达后保存。
 */
class DropSendFlowTest {

    // ---------- 假网关 ----------

    private class FakeGateway(
        var session: Boolean = true,
        var removed: Boolean = false,
        val failText: ((String) -> Exception?) = { null },
        val registerError: Exception? = null
    ) : DropGateway {
        val calls = ArrayList<String>()
        var savedLast: String? = null

        override fun hasSession() = session.also { calls.add("hasSession") }
        override fun localDeviceId() = "and-local".also { calls.add("localDeviceId") }
        override fun isRemovedRemotely() = removed
        override fun ensureRegistered(force: Boolean): String {
            calls.add("ensureRegistered(force=$force)")
            registerError?.let { throw it }
            return "and-local"
        }

        override fun directory(deviceId: String): DropDirectory {
            calls.add("directory($deviceId)")
            return DropDirectory.parse(
                JSONObject(
                    """{"me":{"id":"u1","displayName":"我"},"currentDeviceId":null,
                    "myDevices":[{"id":"pc","name":"我的电脑","platform":"windows","online":true}],
                    "familyDevices":[],"familyMembers":[]}"""
                )
            )
        }

        var savedOwner: String? = null
        var userId: String = "u1"

        override fun lastTargetKey(): String? = savedLast
        override fun lastTargetOwner(): String? = savedOwner
        override fun currentUserId(): String = userId
        override fun saveLastTarget(key: String, ownerId: String) {
            calls.add("saveLastTarget($key)")
            savedLast = key
            savedOwner = ownerId
        }

        override fun sendText(fromDeviceId: String, target: DropTarget, text: String) {
            calls.add("sendText($fromDeviceId)")
            failText(text)?.let { throw it }
        }

        override fun sendFile(fromDeviceId: String, target: DropTarget, stream: SharedStream, onProgress: (Long) -> Unit) {
            calls.add("sendFile(${stream.displayName})")
            onProgress((stream.size ?: 0) / 2)
            onProgress(stream.size ?: 0)
        }
    }

    private val row = DropTargetRow(DropTarget.Device("u1", "pc"), "我的电脑", "Windows", true, false, false)

    // ---------- P1-2：只读加载 ----------

    @Test
    fun loadingTargetsNeverRegistersEvenWhenRemovedRemotely() {
        val gw = FakeGateway(removed = true)
        val r = DropSendFlow.loadTargets(gw)
        assertTrue(r is DropLoadResult.Ready)
        assertEquals(listOf("hasSession", "localDeviceId", "directory(and-local)"), gw.calls)
        assertTrue(gw.calls.none { it.startsWith("ensureRegistered") })
    }

    @Test
    fun loadingWithoutSessionOr401AsksForLogin() {
        assertEquals(DropLoadResult.LoginRequired, DropSendFlow.loadTargets(FakeGateway(session = false)))
        val gw = object : DropGateway by FakeGateway() {
            override fun directory(deviceId: String): DropDirectory = throw DropHttpException(401, "auth", "x")
        }
        assertEquals(DropLoadResult.LoginRequired, DropSendFlow.loadTargets(gw))
        val down = object : DropGateway by FakeGateway() {
            override fun directory(deviceId: String): DropDirectory = throw java.io.IOException("reset")
        }
        assertEquals(DropLoadResult.Failed("网络不可用，请稍后重试"), DropSendFlow.loadTargets(down))
    }

    @Test
    fun sendRegistersFirstWithForceOnlyWhenRemoved() {
        val removed = FakeGateway(removed = true)
        DropSendFlow.send(removed, row, listOf(DropShareItem.Text("hi")))
        assertEquals("ensureRegistered(force=true)", removed.calls.first())
        val normal = FakeGateway(removed = false)
        DropSendFlow.send(normal, row, listOf(DropShareItem.Text("hi")))
        assertEquals("ensureRegistered(force=false)", normal.calls.first())
        assertTrue(normal.calls.indexOf("sendText(and-local)") > 0)
    }

    @Test
    fun registrationFailureSendsNothing() {
        val gw = FakeGateway(registerError = DropHttpException(503, "busy", "服务暂不可用"))
        val o = DropSendFlow.send(gw, row, listOf(DropShareItem.Text("hi")))
        assertEquals(0, o.sent)
        assertTrue(o.retryable)
        assertTrue(o.failures.single().startsWith("登记本机失败"))
        assertTrue(gw.calls.none { it.startsWith("send") || it.startsWith("saveLastTarget") })
        val auth = DropSendFlow.send(FakeGateway(registerError = DropHttpException(401, "auth", "x")), row, listOf(DropShareItem.Text("a"), DropShareItem.Text("b")))
        assertEquals(2, auth.notSentAfterAuthLoss)
    }

    // ---------- 二轮 P2-4：登记阶段失败要能区分（登录引导 / 重试 / 关闭） ----------

    @Test
    fun registrationFailuresAreFlaggedWithTheRightRecovery() {
        val items = listOf(DropShareItem.Text("a"), DropShareItem.Text("b"))
        val auth = DropSendFlow.send(FakeGateway(registerError = DropHttpException(401, "auth", "x")), row, items)
        assertTrue(auth.registrationFailed)
        assertEquals(2, auth.notSentAfterAuthLoss)
        val busy = DropSendFlow.send(FakeGateway(registerError = DropHttpException(503, "busy", "服务暂不可用")), row, items)
        assertTrue(busy.registrationFailed)
        assertEquals(items, busy.retryItems)
        val offline = DropSendFlow.send(FakeGateway(registerError = java.io.IOException("unreachable")), row, items)
        assertEquals(items, offline.retryItems)
        val bad = DropSendFlow.send(FakeGateway(registerError = DropHttpException(400, "bad", "设备名不合法")), row, items)
        assertTrue(bad.registrationFailed)
        assertFalse(bad.retryable)
        assertFalse(DropSendFlow.send(FakeGateway(), row, items).registrationFailed)
    }

    // ---------- 二轮 P2-1：混合失败只重发暂时性失败项 ----------

    @Test
    fun mixedFailuresRetryOnlyTheTransientItems() {
        val big = DropShareItem.Text("太长")
        val flaky = DropShareItem.Text("网络抖动")
        val fine = DropShareItem.Text("正常")
        val gw = FakeGateway(failText = {
            when (it) {
                "太长" -> DropHttpException(413, "too_large", "x")
                "网络抖动" -> java.net.SocketTimeoutException("timeout")
                else -> null
            }
        })
        val o = DropSendFlow.send(gw, row, listOf(big, flaky, fine))
        assertEquals(1, o.sent)
        assertEquals(2, o.failures.size)
        assertEquals(listOf(flaky), o.retryItems)
        val unreadable = object : DropGateway by FakeGateway() {
            override fun sendFile(fromDeviceId: String, target: DropTarget, stream: SharedStream, onProgress: (Long) -> Unit) = throw DropReadException()
        }
        val r = DropSendFlow.send(unreadable, row, listOf(DropShareItem.File(SharedStream("content://x/1", "a.png", "image/png", 1))))
        assertFalse("an unreadable file will not become readable by resending", r.retryable)
    }

    // ---------- 二轮 P2-3：上次目标按账号校验 ----------

    @Test
    fun lastTargetFromAnotherAccountIsNotOffered() {
        val key = DropTarget.Device("u1", "pc").key
        val stale = FakeGateway().apply {
            savedLast = key
            savedOwner = "u-previous-account"
        }
        val r1 = DropSendFlow.loadTargets(stale) as DropLoadResult.Ready
        assertTrue(r1.sections.none { it.title == DropTargetGrouping.SECTION_LAST })
        val same = FakeGateway().apply {
            savedLast = key
            savedOwner = "u1"
        }
        val r2 = DropSendFlow.loadTargets(same) as DropLoadResult.Ready
        assertEquals(DropTargetGrouping.SECTION_LAST, r2.sections.first().title)
        val noOwner = FakeGateway().apply { savedLast = key }
        assertTrue((DropSendFlow.loadTargets(noOwner) as DropLoadResult.Ready).sections.none { it.title == DropTargetGrouping.SECTION_LAST })
    }

    @Test
    fun savedLastTargetRecordsTheSendingAccount() {
        val gw = FakeGateway().apply { userId = "u-current" }
        DropSendFlow.send(gw, row, listOf(DropShareItem.Text("hi")))
        assertEquals("u-current", gw.savedOwner)
    }

    // ---------- P2-8：上次目标只在送达后保存 ----------

    @Test
    fun lastTargetIsSavedOnlyAfterSuccessfulDelivery() {
        val failing = FakeGateway(failText = { java.io.IOException("timeout") })
        val o = DropSendFlow.send(failing, row, listOf(DropShareItem.Text("hi")))
        assertEquals(0, o.sent)
        assertEquals(null, failing.savedLast)
        assertTrue(failing.calls.none { it.startsWith("saveLastTarget") })

        val ok = FakeGateway()
        DropSendFlow.send(ok, row, listOf(DropShareItem.Text("hi")))
        assertEquals(row.target.key, ok.savedLast)
        assertEquals("saveLastTarget(${row.target.key})", ok.calls.last())
    }

    // ---------- P1-3：413 与暂时性失败 ----------

    @Test
    fun http413IsDeterministicAndExplained() {
        val gw = FakeGateway(failText = { DropHttpException(413, "http_413", "服务器返回 413") })
        val o = DropSendFlow.send(gw, row, listOf(DropShareItem.Text("长文")))
        assertEquals(0, o.sent)
        assertFalse("413 must not invite a blind retry", o.retryable)
        assertTrue(o.failures.single().contains("超过服务器单次上限"))
        assertFalse(o.failures.single().contains("服务器返回 413"))
    }

    @Test
    fun networkAnd5xxFailuresAreRetryable() {
        assertTrue(DropSendFlow.send(FakeGateway(failText = { java.io.IOException("reset") }), row, listOf(DropShareItem.Text("x"))).retryable)
        assertTrue(DropSendFlow.send(FakeGateway(failText = { DropHttpException(502, "bad", "网关错误") }), row, listOf(DropShareItem.Text("x"))).retryable)
        for (s in listOf(408, 429, 500, 503)) assertTrue("$s", DropRetryPolicy.isRetryable(s))
        for (s in listOf(400, 403, 404, 413, 415)) assertFalse("$s", DropRetryPolicy.isRetryable(s))
        assertTrue(DropRetryPolicy.isRetryable(null))
    }

    @Test
    fun authLossMidBatchStopsAndCountsRest() {
        var n = 0
        val gw = FakeGateway(failText = { if (++n == 2) DropHttpException(401, "auth", "x") else null })
        val o = DropSendFlow.send(gw, row, listOf(DropShareItem.Text("a"), DropShareItem.Text("b"), DropShareItem.Text("c")))
        assertEquals(1, o.sent)
        assertEquals(2, o.notSentAfterAuthLoss)
        assertEquals(row.target.key, gw.savedLast)
    }

    @Test
    fun sensitiveBatchesDoNotLeakFileNamesInProgress() {
        val labels = ArrayList<String>()
        val file = DropShareItem.File(SharedStream("content://x/1", "工资单.pdf", "image/png", 10))
        DropSendFlow.send(FakeGateway(), row, listOf(file), maskLabels = true, onItem = { _, l -> labels.add(l) }, onProgress = { _, l, _, _ -> labels.add(l) })
        assertTrue(labels.isNotEmpty())
        assertTrue(labels.none { it.contains("工资单") })
    }

    @Test
    fun ioSubmitIsSafeAfterShutdown() {
        val ex = Executors.newSingleThreadExecutor()
        ex.shutdownNow()
        assertFalse(DropIo.submit(ex) { throw AssertionError("must not run") })
        val live = Executors.newSingleThreadExecutor()
        try {
            assertTrue(DropIo.submit(live) {})
        } finally {
            live.shutdownNow()
        }
    }

    // ---------- P1-1：焦点 / 销毁门控的剪贴板重试 ----------

    private class FakeScheduler : DropScheduler {
        val queue = ArrayList<Pair<Runnable, Long>>()
        override fun post(task: Runnable, delayMs: Long) {
            queue.add(task to delayMs)
        }

        override fun cancel(task: Runnable) {
            queue.removeAll { it.first === task }
        }

        fun runAll() {
            val now = ArrayList(queue)
            queue.clear()
            now.forEach { it.first.run() }
        }
    }

    @Test
    fun retryIsCancelledOnFocusLossAndResumedOnRefocus() {
        val sch = FakeScheduler()
        var focused = true
        val attempts = ArrayList<Int>()
        val gate = DropFocusRetry(sch, canRead = { focused }, read = { a -> attempts.add(a); a >= 1 })
        gate.onFocusChanged(true)
        assertEquals(listOf(0), attempts)
        assertEquals(DropFocusRetry.RETRY_DELAY_MS, sch.queue.single().second)
        focused = false
        gate.onFocusChanged(false)
        assertTrue("pending retry revoked on focus loss", sch.queue.isEmpty())
        assertFalse(gate.hasPendingRetry)
        focused = true
        gate.onFocusChanged(true)
        assertEquals("refocus resumes the retry attempt, not a fresh read", listOf(0, 1), attempts)
        assertTrue(gate.isDone)
        gate.onFocusChanged(true)
        assertEquals(listOf(0, 1), attempts)
    }

    @Test
    fun retryNeverReadsAfterDestroyOrWithoutFocus() {
        val sch = FakeScheduler()
        var alive = true
        val attempts = ArrayList<Int>()
        val gate = DropFocusRetry(sch, canRead = { alive }, read = { a -> attempts.add(a); false })
        gate.onFocusChanged(true)
        gate.cancel()
        assertTrue(sch.queue.isEmpty())
        sch.runAll()
        gate.onFocusChanged(true)
        assertEquals(listOf(0), attempts)

        val sch2 = FakeScheduler()
        val attempts2 = ArrayList<Int>()
        val gate2 = DropFocusRetry(sch2, canRead = { alive }, read = { a -> attempts2.add(a); false })
        gate2.onFocusChanged(true)
        alive = false // 例如 isFinishing / 已失焦但回调已在队列里
        sch2.runAll()
        assertEquals("canRead() re-checked right before the delayed read", listOf(0), attempts2)
    }

    @Test
    fun retryGivesUpAfterOneExtraAttempt() {
        val sch = FakeScheduler()
        val attempts = ArrayList<Int>()
        val gate = DropFocusRetry(sch, canRead = { true }, read = { a -> attempts.add(a); false })
        gate.onFocusChanged(true)
        sch.runAll()
        sch.runAll()
        assertEquals(listOf(0, 1), attempts)
        assertTrue(gate.isDone)
        assertTrue(sch.queue.isEmpty())
    }

    // ---------- P1-3：字节预算本身 ----------

    @Test
    fun textBudgetMatchesOrgJsonEscaping() {
        val samples = listOf("abc", "中文", "🍊x", "\"\\/", "\n\t\r\b\u000C", "\u0001\u001f", "\u0085 €", "</script>")
        for (s in samples) {
            val real = JSONObject().put("t", s).toString().toByteArray(Charsets.UTF_8).size - "{\"t\":\"\"}".length
            assertTrue("$s: budget ${DropTextBudget.jsonBytes(s)} must cover real $real", DropTextBudget.jsonBytes(s) >= real)
        }
        assertEquals(3 * 10, DropTextBudget.jsonBytes("橙".repeat(10)))
        val fit = DropTextBudget.fit("橙".repeat(100_000))
        assertTrue(fit.cutByBytes)
        assertFalse(fit.cutByChars)
        assertEquals(DropLimits.MAX_TEXT_JSON_BYTES / 3, fit.text.length)
        val chars = DropTextBudget.fit("x".repeat(100_001))
        assertTrue(chars.cutByChars)
        assertEquals(100_000, chars.text.length)
    }
}
