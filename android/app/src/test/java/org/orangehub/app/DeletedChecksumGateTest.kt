package org.orangehub.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest

/** 删除防回传：备份前删除黑名单过滤的纯逻辑。 */
class DeletedChecksumGateTest {

    private fun sha1(value: String): String =
        MessageDigest.getInstance("SHA-1").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    private data class Item(val name: String, val sha1Hex: String)

    @Test
    fun hitsAreSkippedAndOnlyRequestedChecksumsCount() {
        val a = sha1("a")
        val b = sha1("b")
        val foreign = sha1("not-requested")
        val body = JSONObject().put("ok", true).put("deleted", listOf(a.uppercase(), foreign)).toString()
        val result = DeletedChecksumGate.interpret(200, body, listOf(a, b))
        assertEquals(DeletedChecksumGate.BatchResult.Ok(setOf(a)), result)

        val items = listOf(Item("a.jpg", a), Item("b.jpg", b), Item("c.jpg", "bad"))
        val (blocked, rest) = DeletedChecksumGate.partition(items, setOf(a)) { it.sha1Hex }
        assertEquals(listOf("a.jpg"), blocked.map { it.name })
        assertEquals(listOf("b.jpg", "c.jpg"), rest.map { it.name })
    }

    @Test
    fun malformedResponseDegradesWithoutBlocking() {
        val req = listOf(sha1("a"))
        for ((status, body) in listOf(
            200 to "not json",
            200 to "{\"ok\":false,\"deleted\":[]}",
            200 to "{\"ok\":true}",
            401 to "{}",
            403 to "{}",
            404 to "{}",
            500 to "{}",
            502 to ""
        )) {
            val r = DeletedChecksumGate.interpret(status, body, req)
            assertTrue("HTTP $status / $body must degrade", r is DeletedChecksumGate.BatchResult.Degraded)
            assertTrue((r as DeletedChecksumGate.BatchResult.Degraded).reason.isNotBlank())
        }
        assertNull(DeletedChecksumGate.parseDeletedResponse("[]", req))
    }

    @Test
    fun batchesNeverExceedServerCap() {
        val all = (0 until 1201).map { sha1("n$it") }
        val batches = DeletedChecksumGate.batches(all)
        assertEquals(listOf(500, 500, 201), batches.map { it.size })
        assertEquals(all.toSet(), batches.flatten().toSet())
        assertEquals(listOf(1, 1), DeletedChecksumGate.batches(listOf(sha1("x"), sha1("y")), maxBatch = 1).map { it.size })
        val payload = JSONObject(String(DeletedChecksumGate.buildPayload(batches[2]), Charsets.UTF_8))
        assertEquals(201, payload.getJSONArray("checksums").length())
    }

    @Test
    fun normalizesAndDeduplicatesHex() {
        val a = sha1("a")
        assertEquals(a, DeletedChecksumGate.normalizeSha1(" ${a.uppercase()} "))
        assertNull(DeletedChecksumGate.normalizeSha1(a.drop(1)))
        assertNull(DeletedChecksumGate.normalizeSha1("z".repeat(40)))
        assertNull(DeletedChecksumGate.normalizeSha1(null))
        assertEquals(listOf(listOf(a)), DeletedChecksumGate.batches(listOf(a, a.uppercase(), "bogus", "")))
    }
}
