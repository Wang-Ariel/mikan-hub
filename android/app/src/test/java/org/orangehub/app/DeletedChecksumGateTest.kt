package org.orangehub.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest

/** 删除防回传：备份前删除黑名单过滤与可撤销本地跳过标记的纯逻辑。 */
class DeletedChecksumGateTest {

    private fun sha1(value: String): String =
        MessageDigest.getInstance("SHA-1").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    private data class Item(val name: String, val sha1Hex: String)

    private fun body(deleted: List<Any?>, rev: Any? = 1): String {
        val obj = JSONObject().put("ok", true).put("deleted", JSONArray(deleted))
        if (rev != null) obj.put("tombstoneRev", rev)
        return obj.toString()
    }

    @Test
    fun hitsAreSkippedAndOnlyRequestedChecksumsCount() {
        val a = sha1("a")
        val b = sha1("b")
        val foreign = sha1("not-requested")
        val result = DeletedChecksumGate.interpret(200, body(listOf(a.uppercase(), foreign), 7), listOf(a, b))
        assertEquals(DeletedChecksumGate.BatchResult.Ok(setOf(a), 7L), result)

        val items = listOf(Item("a.jpg", a), Item("b.jpg", b), Item("c.jpg", "bad"))
        val (blocked, rest) = DeletedChecksumGate.partition(items, setOf(a)) { it.sha1Hex }
        assertEquals(listOf("a.jpg"), blocked.map { it.name })
        assertEquals(listOf("b.jpg", "c.jpg"), rest.map { it.name })
    }

    @Test
    fun malformedResponseDegradesWithoutBlocking() {
        val req = listOf(sha1("a"))
        for ((status, raw) in listOf(
            200 to "not json",
            200 to "{\"ok\":false,\"deleted\":[]}",
            200 to "{\"ok\":true}",
            401 to "{}",
            403 to "{}",
            404 to "{}",
            500 to "{}",
            502 to ""
        )) {
            val r = DeletedChecksumGate.interpret(status, raw, req)
            assertTrue("HTTP $status / $raw must degrade", r is DeletedChecksumGate.BatchResult.Degraded)
            assertTrue((r as DeletedChecksumGate.BatchResult.Degraded).reason.isNotBlank())
        }
        assertNull(DeletedChecksumGate.parseDeletedResponse("[]", req))
    }

    @Test
    fun malformedArrayItemsDegradeInsteadOfBeingSkipped() {
        val a = sha1("a")
        for (bad in listOf<Any?>("zz", 42, JSONObject.NULL, a.drop(1), JSONObject().put("x", 1))) {
            val r = DeletedChecksumGate.interpret(200, body(listOf(a, bad)), listOf(a))
            assertEquals("malformed item $bad must degrade", DeletedChecksumGate.BatchResult.Degraded("响应格式异常"), r)
        }
        assertNull(DeletedChecksumGate.parseTombstoneRev(body(listOf(a), -1)))
        assertNull(DeletedChecksumGate.parseTombstoneRev(body(listOf(a), "5")))
        assertNull(DeletedChecksumGate.parseTombstoneRev(body(listOf(a), null)))
        assertEquals(DeletedChecksumGate.BatchResult.Ok(setOf(a), null), DeletedChecksumGate.interpret(200, body(listOf(a), null), listOf(a)))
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

    @Test
    fun restoreOrClearRevisionRevalidatesAndAllowsUploadOnSecondRound() {
        val photo = Item("IMG_0001.jpg", sha1("photo"))
        val t0 = 1_700_000_000_000L
        // Round 1: hub says the photo was deleted in Orange Hub at tombstoneRev 5 -> skipped & marked locally.
        val round1 = DeletedChecksumGate.interpret(200, body(listOf(photo.sha1Hex), 5), listOf(photo.sha1Hex))
        round1 as DeletedChecksumGate.BatchResult.Ok
        val (blocked1, _) = DeletedChecksumGate.partition(listOf(photo), round1.deleted) { it.sha1Hex }
        assertEquals(listOf(photo), blocked1)
        val marker = DeletedChecksumGate.encodeSkipMarker(round1.tombstoneRev!!, t0)
        assertTrue("Same revision inside TTL keeps skipping without asking again", DeletedChecksumGate.shouldSkip(marker, 5L, t0 + 60_000))

        // Web restore (or explicit clear) bumps the revision to 6 -> the local marker no longer applies.
        assertFalse(DeletedChecksumGate.shouldSkip(marker, 6L, t0 + 120_000))
        // Round 2: re-query returns no hit -> the photo goes to normal dedup/upload again.
        val round2 = DeletedChecksumGate.interpret(200, body(emptyList(), 6), listOf(photo.sha1Hex))
        round2 as DeletedChecksumGate.BatchResult.Ok
        val (blocked2, allowed2) = DeletedChecksumGate.partition(listOf(photo), round2.deleted) { it.sha1Hex }
        assertTrue(blocked2.isEmpty())
        assertEquals(listOf(photo), allowed2)
    }

    @Test
    fun skipMarkersExpireAndRejectGarbage() {
        val t0 = 1_700_000_000_000L
        val marker = DeletedChecksumGate.encodeSkipMarker(3, t0)
        assertTrue("Hub unreachable this run: honour marker only within TTL", DeletedChecksumGate.shouldSkip(marker, null, t0 + 1000))
        assertFalse(DeletedChecksumGate.shouldSkip(marker, null, t0 + DeletedChecksumGate.SKIP_MARKER_TTL_MS + 1))
        assertFalse(DeletedChecksumGate.shouldSkip(marker, 3L, t0 + DeletedChecksumGate.SKIP_MARKER_TTL_MS + 1))
        assertFalse("Clock moved backwards", DeletedChecksumGate.shouldSkip(marker, 3L, t0 - 1))
        for (bad in listOf(null, "", "true", "3", "x:1", "3:y", "-1:$t0", "1:2:3")) {
            assertFalse("garbage marker $bad", DeletedChecksumGate.shouldSkip(bad, 3L, t0))
        }
    }
}
