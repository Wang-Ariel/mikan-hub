package org.orangehub.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

/**
 * Pure-JVM JUnit 4 tests for Orange Hub Android notification click-to-deep-link (Batch 2, Round 4):
 *  - Strict same-origin & relative-path validator with strictly idempotent 512-char canonical length policy
 *  - Comprehensive malicious / malformed / length-limit security rejections (fail-closed to "/")
 *  - Server notification payload extraction (SSE & Poll JSON fields)
 *  - Upgrade-safe monotonic 31-bit posting IDs (>= 200_000, disjoint from v2.3.5 42_000..141_999) + dedicated NOTIFICATION_TAG
 *  - HMAC-SHA256 Intent provenance signing/verification & strictly bounded replay cache
 *  - Genuine post-boot settlement before invoking __onNotificationDeepLink__, positive guest share content signal,
 *    async Promise router acknowledgement & NO_ROUTER pending preservation with bounded fallback
 *  - Per-committed-document nonce token + activeMainFrameLoadId + SPA history.replaceState compatibility + strict fail-closed guards
 *  - Single-source NotificationPrefs deferred OAuth target persistence across Activity recreation + TTL + full cancel/logout cleanup
 *  - Hosted `/a/<slug>/` artifact isolation outside privileged WebView (Codex B1)
 */
class NotificationDeepLinkTest {

    private val baseOrigin = OriginGuard.BASE_URL
    private val sampleUuid = "12345678-1234-1234-1234-123456789abc"
    private val testHmacKey = NotificationIntentSigner.generateKeyBytes()
    private val actionOpenNotif = NotificationDeepLinkIds.ACTION_OPEN_NOTIFICATION_DEEPLINK

    private class InMemoryDeferredStore : DeferredOAuthTargetStore {
        var record: DeferredOAuthDeepLinkRecord? = null
        var saveCount: Int = 0
        var clearCount: Int = 0

        override fun save(record: DeferredOAuthDeepLinkRecord): Boolean {
            this.record = record
            saveCount += 1
            return true
        }

        override fun load(): DeferredOAuthDeepLinkRecord? = record

        override fun clear(): Boolean {
            record = null
            clearCount += 1
            return true
        }
    }

    private fun signTarget(
        canonicalTarget: String,
        eventId: Long,
        token: String,
        key: ByteArray = testHmacKey
    ): String = NotificationIntentSigner.sign(
        keyBytes = key,
        action = actionOpenNotif,
        eventId = eventId,
        replayToken = token,
        canonicalTarget = canonicalTarget
    )

    // === 1. Valid Relative, Same-Origin & Strictly Idempotent 512-Char Canonical Policy (R3 Minor 2) ===

    @Test
    fun validator_acceptsValidRelativeRoutesMatchingWebBatch1() {
        val home = NotificationDeepLinkValidator.validate("/")
        assertTrue(home.valid)
        assertEquals("/", home.canonicalPath)
        assertEquals("$baseOrigin/", home.canonicalUrl)
        assertEquals(NotificationTargetKind.HUB_SPA, home.kind)

        val photosAlbum = NotificationDeepLinkValidator.validate("/#tab=photos&sub=albums&album=$sampleUuid")
        assertTrue(photosAlbum.valid)
        assertEquals("/#tab=photos&sub=albums&album=$sampleUuid", photosAlbum.canonicalPath)
        assertEquals("$baseOrigin/#tab=photos&sub=albums&album=$sampleUuid", photosAlbum.canonicalUrl)
        assertEquals(NotificationTargetKind.HUB_SPA, photosAlbum.kind)

        val storeCat = NotificationDeepLinkValidator.validate("/family?tab=store&cat=web#mf=family")
        assertTrue(storeCat.valid)
        assertEquals("/?tab=store&cat=web#mf=family", storeCat.canonicalPath)
        assertEquals(NotificationTargetKind.HUB_SPA, storeCat.kind)

        val exploreCity = NotificationDeepLinkValidator.validate("/#tab=photos&sub=explore&city=北京&from=2026-01-01&to=2026-01-31")
        assertTrue(exploreCity.valid)
        assertEquals(
            "/#tab=photos&sub=explore&city=%E5%8C%97%E4%BA%AC&from=2026-01-01&to=2026-01-31",
            exploreCity.canonicalPath
        )
        assertEquals(NotificationTargetKind.HUB_SPA, exploreCity.kind)

        val exploreDupes = NotificationDeepLinkValidator.validate("/store#tab=photos&sub=explore&view=duplicates")
        assertTrue(exploreDupes.valid)
        assertEquals("/#tab=photos&sub=explore&view=duplicates", exploreDupes.canonicalPath)

        val shareShort = NotificationDeepLinkValidator.validate("/s/abc_123-XYZ")
        assertTrue(shareShort.valid)
        assertEquals("/s/abc_123-XYZ", shareShort.canonicalPath)
        assertEquals("$baseOrigin/s/abc_123-XYZ", shareShort.canonicalUrl)
        assertEquals(NotificationTargetKind.SHARE, shareShort.kind)

        val shareLongAlias = NotificationDeepLinkValidator.validate("/share/myShare_01")
        assertTrue(shareLongAlias.valid)
        assertEquals("/s/myShare_01", shareLongAlias.canonicalPath)
        assertEquals(NotificationTargetKind.SHARE, shareLongAlias.kind)

        val shareInHash = NotificationDeepLinkValidator.validate("/#share=fromHash_99")
        assertTrue(shareInHash.valid)
        assertEquals("/s/fromHash_99", shareInHash.canonicalPath)
        assertEquals(NotificationTargetKind.SHARE, shareInHash.kind)

        val shareInQuery = NotificationDeepLinkValidator.validate("/?share=fromQuery_99")
        assertTrue(shareInQuery.valid)
        assertEquals("/s/fromQuery_99", shareInQuery.canonicalPath)
        assertEquals(NotificationTargetKind.SHARE, shareInQuery.kind)

        val artifactSlash = NotificationDeepLinkValidator.validate("/a/trip-2026.v1/")
        assertTrue(artifactSlash.valid)
        assertEquals("/a/trip-2026.v1/", artifactSlash.canonicalPath)
        assertEquals("$baseOrigin/a/trip-2026.v1/", artifactSlash.canonicalUrl)
        assertEquals(NotificationTargetKind.ARTIFACT, artifactSlash.kind)

        val artifactNoTrailingSlash = NotificationDeepLinkValidator.validate("/a/trip-2026")
        assertTrue(artifactNoTrailingSlash.valid)
        assertEquals("/a/trip-2026/", artifactNoTrailingSlash.canonicalPath)
        assertEquals(NotificationTargetKind.ARTIFACT, artifactNoTrailingSlash.kind)
    }

    @Test
    fun validator_enforcesIdempotent512CharCanonicalLengthAcrossAsciiSpacesAndCjkExpansion() {
        // Space -> '+', '*' kept unencoded, '~' -> '%7E' (exact WHATWG URLSearchParams parity)
        val specialChars = NotificationDeepLinkValidator.validate(
            "/#tab=photos&sub=explore&city=New York *~&q=summer beach trip 2026"
        )
        assertTrue(specialChars.valid)
        assertEquals(
            "/#tab=photos&sub=explore&city=New+York+*%7E&q=summer+beach+trip+2026",
            specialChars.canonicalPath
        )

        // 1. 358-char ASCII photo-search with spaces -> WHATWG '+' keeps canonical length 358 (<= 512) -> ACCEPTED & idempotent
        val asciiCity = "New York Central Park " + "East Side ".repeat(8) + "NY1234"
        val asciiQ = "summer family beach trip 2026 " + "a b ".repeat(20) + "a bcdefghi"
        val asciiPhotoSearch358 =
            "/#tab=photos&sub=explore&pf=favorites&cat=photo&person=$sampleUuid&from=2026-01-01&to=2026-12-31&city=$asciiCity&q=$asciiQ"
        assertEquals(358, asciiPhotoSearch358.length)
        val asciiVerdict = NotificationDeepLinkValidator.validate(asciiPhotoSearch358)
        assertTrue("358-char ASCII photo-search with spaces must be accepted", asciiVerdict.valid)
        assertEquals(358, asciiVerdict.canonicalPath.length)
        assertTrue(asciiVerdict.canonicalPath.contains("New+York+Central+Park+"))
        assertFalse(asciiVerdict.canonicalPath.contains("%20"))
        assertEquals(asciiVerdict.canonicalPath, NotificationDeepLinkValidator.normalize(asciiVerdict.canonicalPath))

        // 2. 358-char mixed CJK + ASCII photo-search whose canonical length stays <= 512 -> ACCEPTED & idempotent
        val cityVal = "北京 朝阳 Park " + "New York ".repeat(11) + "NYC1"
        val qVal = "summer family beach trip 2026 " + "a b ".repeat(20) + "a bc"
        val photoSearch358 =
            "/#tab=photos&sub=explore&pf=favorites&cat=photo&person=$sampleUuid&from=2026-01-01&to=2026-12-31&city=$cityVal&q=$qVal"
        assertEquals(358, photoSearch358.length)
        val photoVerdict = NotificationDeepLinkValidator.validate(photoSearch358)
        assertTrue("358-char mixed photo-search target must be accepted", photoVerdict.valid)
        assertTrue(photoVerdict.canonicalPath.length <= 512)
        assertEquals(photoVerdict.canonicalPath, NotificationDeepLinkValidator.normalize(photoVerdict.canonicalPath))

        // 3. 87-char raw CJK photo-search (60 CJK chars) expands to 567 canonical chars (> 512) ->
        //    MUST fail closed to "/" on first pass and be strictly idempotent!
        val cjk87 = "/#tab=photos&sub=explore&q=" + "北".repeat(60)
        assertEquals(87, cjk87.length)
        val cjk87Verdict = NotificationDeepLinkValidator.validate(cjk87)
        assertFalse("87-char CJK target expanding to 567 canonical chars must be rejected", cjk87Verdict.valid)
        assertEquals("canonical_target_too_long", cjk87Verdict.reason)
        assertEquals("/", cjk87Verdict.canonicalPath)
        assertEquals("/", NotificationDeepLinkValidator.normalize(cjk87))
        assertEquals("/", NotificationDeepLinkValidator.normalize(NotificationDeepLinkValidator.normalize(cjk87)))

        // 4. Shorter CJK photo-search (40 CJK chars -> 27 + 360 = 387 canonical chars <= 512) -> ACCEPTED & idempotent
        val cjk40 = "/#tab=photos&sub=explore&q=" + "京".repeat(40)
        val cjk40Verdict = NotificationDeepLinkValidator.validate(cjk40)
        assertTrue("40-char CJK target (387 canonical chars <= 512) must be accepted", cjk40Verdict.valid)
        assertEquals(387, cjk40Verdict.canonicalPath.length)
        assertEquals(cjk40Verdict.canonicalPath, NotificationDeepLinkValidator.normalize(cjk40Verdict.canonicalPath))

        // 5. Exact 512-char canonical boundary -> ACCEPTED & idempotent; 513-char canonical -> fails closed to "/"
        val padPrefix = "/?tab=photos&sub=explore&city=${"a".repeat(110)}&q=${"b".repeat(110)}#tab=photos&sub=explore&person=$sampleUuid&from=2026-01-01&to=2026-12-31&city=${"c".repeat(90)}&q="
        val remainFor512 = 512 - padPrefix.length
        assertTrue(remainFor512 in 1..120)
        val exact512 = padPrefix + "d".repeat(remainFor512)
        assertEquals(512, exact512.length)
        val v512 = NotificationDeepLinkValidator.validate(exact512)
        assertTrue("Exact 512-char canonical target must be accepted", v512.valid)
        assertEquals(512, v512.canonicalPath.length)
        assertEquals(v512.canonicalPath, NotificationDeepLinkValidator.normalize(v512.canonicalPath))

        val over512 = padPrefix + "d".repeat(remainFor512 + 1)
        assertEquals(513, over512.length)
        val v513 = NotificationDeepLinkValidator.validate(over512)
        assertFalse("513-char target must be rejected", v513.valid)
        assertEquals("/", v513.canonicalPath)

        // Exact 512-char vs 513-char canonical boundary via CJK expansion:
        // prefix "/#tab=photos&sub=explore&q=" is 27 chars; 53 CJK chars = 477 chars -> 504 + 8 ASCII = 512!
        val cjkExact512 = "/#tab=photos&sub=explore&q=" + "汉".repeat(53) + "a".repeat(8)
        val cjk512Verdict = NotificationDeepLinkValidator.validate(cjkExact512)
        assertTrue("Exact 512-char CJK-expanded canonical target must be accepted", cjk512Verdict.valid)
        assertEquals(512, cjk512Verdict.canonicalPath.length)
        assertEquals(cjk512Verdict.canonicalPath, NotificationDeepLinkValidator.normalize(cjk512Verdict.canonicalPath))

        val cjkOver513 = "/#tab=photos&sub=explore&q=" + "汉".repeat(53) + "a".repeat(9)
        val cjk513Verdict = NotificationDeepLinkValidator.validate(cjkOver513)
        assertFalse("513-char CJK-expanded canonical target must fail closed to '/'", cjk513Verdict.valid)
        assertEquals("canonical_target_too_long", cjk513Verdict.reason)
        assertEquals("/", cjk513Verdict.canonicalPath)
    }

    @Test
    fun validator_acceptsStrictlySameOriginUrlsAndNormalizes() {
        val exact = NotificationDeepLinkValidator.validate("$baseOrigin/s/share_01")
        assertTrue(exact.valid)
        assertEquals("/s/share_01", exact.canonicalPath)
        assertEquals("$baseOrigin/s/share_01", exact.canonicalUrl)
        assertEquals(NotificationTargetKind.SHARE, exact.kind)

        val explicit443 = NotificationDeepLinkValidator.validate(
            "https://${OriginGuard.BASE_HOST.uppercase(Locale.ROOT)}:443/#tab=photos&sub=albums&album=$sampleUuid"
        )
        assertTrue(explicit443.valid)
        assertEquals("/#tab=photos&sub=albums&album=$sampleUuid", explicit443.canonicalPath)
        assertEquals("$baseOrigin/#tab=photos&sub=albums&album=$sampleUuid", explicit443.canonicalUrl)

        val sameOriginWithSpacesAndCjk = NotificationDeepLinkValidator.validate(
            "$baseOrigin/#tab=photos&sub=explore&city=北京 朝阳&q=summer trip"
        )
        assertTrue(sameOriginWithSpacesAndCjk.valid)
        assertEquals(
            "/#tab=photos&sub=explore&city=%E5%8C%97%E4%BA%AC+%E6%9C%9D%E9%98%B3&q=summer+trip",
            sameOriginWithSpacesAndCjk.canonicalPath
        )

        val originRootNoSlash = NotificationDeepLinkValidator.validate(baseOrigin)
        assertTrue(originRootNoSlash.valid)
        assertEquals("/", originRootNoSlash.canonicalPath)
        assertEquals("$baseOrigin/", originRootNoSlash.canonicalUrl)

        val sameOriginArtifact = NotificationDeepLinkValidator.validate("$baseOrigin/a/my-report")
        assertTrue(sameOriginArtifact.valid)
        assertEquals("/a/my-report/", sameOriginArtifact.canonicalPath)
        assertEquals("$baseOrigin/a/my-report/", sameOriginArtifact.canonicalUrl)
        assertEquals(NotificationTargetKind.ARTIFACT, sameOriginArtifact.kind)
    }

    // === 2. Malicious & Negative Security Rejections ===

    @Test
    fun validator_rejectsDangerousSchemesCrossOriginProtocolRelativeBackslashUserinfoControlAndTraversal() {
        val maliciousCases = listOf(
            "javascript:alert(1)",
            "JAVASCRIPT:alert(document.cookie)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "content://com.android.contacts/data",
            "intent:#Intent;scheme=https;package=com.evil;end",
            "vbscript:msgbox(1)",
            "blob:${OriginGuard.BASE_URL}/1234",
            "about:blank",
            "https://evil.com/s/abc123",
            "https://${OriginGuard.BASE_HOST}.evil.com/s/abc123",
            "http://${OriginGuard.BASE_HOST}/s/abc123",
            "https://${OriginGuard.BASE_HOST}:8443/s/abc123",
            "https://${OriginGuard.BASE_HOST}:80/s/abc123",
            "//evil.com/s/abc123",
            "///evil.com/s/abc123",
            "/\\evil.com",
            "\\\\evil.com",
            "/s/abc\\..\\evil",
            "/%5cevil.com",
            "https://${OriginGuard.BASE_HOST}@evil.com/s/abc123",
            "https://user:pass@${OriginGuard.BASE_HOST}/s/abc123",
            "https://user@${OriginGuard.BASE_HOST}/",
            "/s/abc123\r\nX-Injected: 1",
            "/s/abc123\n",
            "/s/abc123\u0000",
            "\t/s/abc123",
            "/s/abc123\u007F",
            "/%00",
            "/%0a",
            "/%0d",
            "/s/../a/demo/",
            "/s/%2e%2e/a/demo/",
            "/family/..",
            "/./s/abc123",
            "/s/%ZZ",
            "/s/%C0%AF",
            "/#javascript:alert(1)",
            "/#//evil.com",
            "/#tab=photos&sub=explore&q=javascript:alert(1)",
            "/#tab=photos&sub=explore&city=data:text/html,1",
            "/?evil=1",
            "/#tab=invalid",
            "/#tab=photos&sub=albums&album=not-a-uuid",
            "/#tab=photos&sub=explore&from=2026-13-99-bad",
            "/api/family/me",
            "/api/family/mobile/exchange?code=abc",
            "/a/my-site/subpath/index.html",
            "/a/my-site/?foo=bar",
            "/a/my-site/#frag",
            "/s/ab",
            "/s/abc123?foo=bar",
            "/s/abc123#frag",
            "s/abc123",
            "#tab=photos",
            "?tab=store"
        )

        for (raw in maliciousCases) {
            val verdict = NotificationDeepLinkValidator.validate(raw)
            assertFalse("Expected rejection for: $raw", verdict.valid)
            assertEquals("Invalid input must fail closed to '/': $raw", "/", verdict.canonicalPath)
            assertEquals("Invalid input must fail closed to base '/': $raw", "$baseOrigin/", verdict.canonicalUrl)
            assertEquals(NotificationTargetKind.HUB_SPA, verdict.kind)
        }
    }

    @Test
    fun validator_rejectsNullBlankAndOverlyLongInputsSafely() {
        assertFalse(NotificationDeepLinkValidator.validate(null).valid)
        assertEquals("/", NotificationDeepLinkValidator.normalize(null))
        assertFalse(NotificationDeepLinkValidator.validate("").valid)
        assertFalse(NotificationDeepLinkValidator.validate("   ").valid)

        val over2048 = "/#tab=photos&sub=explore&q=" + "a".repeat(2050)
        val verdict2048 = NotificationDeepLinkValidator.validate(over2048)
        assertFalse(verdict2048.valid)
        assertEquals("/", verdict2048.canonicalPath)

        val over512Rel = "/#tab=photos&sub=explore&q=" + "b".repeat(600)
        val verdict512 = NotificationDeepLinkValidator.validate(over512Rel)
        assertFalse(verdict512.valid)
        assertEquals("/", verdict512.canonicalPath)
    }

    // === 3. Server Payload Extraction ===

    @Test
    fun payloadExtraction_matchesServerJsonFieldsWithPrecedence() {
        val ssePayload = JSONObject()
            .put("id", 77)
            .put("title", "新分享")
            .put("body", "查看详情")
            .put("url", "/s/fromUrl")
            .put("target", "/s/fromTarget")
        assertEquals("/s/fromTarget", NotificationDeepLinkValidator.extractTargetFromPayload(ssePayload))

        val urlOnlyPayload = JSONObject()
            .put("id", 78)
            .put("url", "/#tab=photos&sub=albums")
        assertEquals("/#tab=photos&sub=albums", NotificationDeepLinkValidator.extractTargetFromPayload(urlOnlyPayload))

        val targetUrlPayload = JSONObject().put("targetUrl", "/a/family-trip/")
        assertEquals("/a/family-trip/", NotificationDeepLinkValidator.extractTargetFromPayload(targetUrlPayload))

        val deepLinkPayload = JSONObject().put("deepLink", "/s/dl_123")
        assertEquals("/s/dl_123", NotificationDeepLinkValidator.extractTargetFromPayload(deepLinkPayload))

        val nonStringPayload = JSONObject().put("target", 12345).put("url", "/s/fallback_ok")
        assertEquals("/s/fallback_ok", NotificationDeepLinkValidator.extractTargetFromPayload(nonStringPayload))

        assertEquals("/", NotificationDeepLinkValidator.extractTargetFromPayload(JSONObject()))
        assertEquals("/", NotificationDeepLinkValidator.extractTargetFromPayload(null))
    }

    // === 4. Upgrade-Safe Non-Colliding Monotonic 31-Bit Posting IDs & Dedicated Tag (R3 Minor 1 / R4) ===

    @Test
    fun postingIds_eliminateModuloReusedServerIdAndLegacyV235UpgradeCollisions() {
        var postingCursor = 0
        val allocatePostingId = {
            postingCursor = NotificationDeepLinkIds.nextPostingId(postingCursor)
            postingCursor
        }

        // 1. Distinct positive server IDs separated by the old 1_000_000_000 modulo span NEVER collide
        val wideA = NotificationDeepLinkIds.allocateIdentity(1L, allocatePostingId)
        val wideB = NotificationDeepLinkIds.allocateIdentity(1_000_000_001L, allocatePostingId)
        assertNotEquals(wideA.notificationId, wideB.notificationId)
        assertNotEquals(wideA.requestCode, wideB.requestCode)
        assertNotEquals(wideA.eventUri, wideB.eventUri)
        assertEquals(1L, wideA.serverEventId)
        assertEquals(1_000_000_001L, wideB.serverEventId)
        assertEquals("${NotificationDeepLinkIds.NOTIFICATION_URI_SCHEME}://event/post/200000", wideA.eventUri)
        assertEquals("${NotificationDeepLinkIds.NOTIFICATION_URI_SCHEME}://event/post/200001", wideB.eventUri)
        assertEquals(NotificationDeepLinkIds.NOTIFICATION_TAG, wideA.notificationTag)
        assertEquals("orange_hub_notif_v2", wideA.notificationTag)

        // 2. Reused positive server ID posted across distinct deliveries NEVER collides
        val reused1 = NotificationDeepLinkIds.allocateIdentity(42L, allocatePostingId)
        val reused2 = NotificationDeepLinkIds.allocateIdentity(42L, allocatePostingId)
        assertNotEquals(reused1.notificationId, reused2.notificationId)
        assertNotEquals(reused1.requestCode, reused2.requestCode)
        assertNotEquals(reused1.eventUri, reused2.eventUri)
        assertEquals(42L, reused1.serverEventId)
        assertEquals(42L, reused2.serverEventId)
        assertEquals(42L, reused1.effectiveEventId)
        assertEquals(42L, reused2.effectiveEventId)
        val tok1 = NotificationDeepLinkIds.buildReplayToken(reused1.postingId, reused1.effectiveEventId, "same-nonce")
        val tok2 = NotificationDeepLinkIds.buildReplayToken(reused2.postingId, reused2.effectiveEventId, "same-nonce")
        assertNotEquals("Distinct deliveries of reused server ID must have distinct replay tokens", tok1, tok2)

        // 3. Missing server IDs (0L / negative) NEVER collide and stay disjoint from reserved foreground IDs
        val missing1 = NotificationDeepLinkIds.allocateIdentity(0L, allocatePostingId)
        val missing2 = NotificationDeepLinkIds.allocateIdentity(0L, allocatePostingId)
        val missing3 = NotificationDeepLinkIds.allocateIdentity(-5L, allocatePostingId)
        assertNotEquals(missing1.notificationId, missing2.notificationId)
        assertNotEquals(missing2.notificationId, missing3.notificationId)
        assertNotEquals(missing1.eventUri, missing2.eventUri)
        assertEquals(0L, missing1.serverEventId)
        assertTrue(missing1.effectiveEventId < 0L)

        // 4. Upgrade isolation from v2.3.5 (42_000..141_999) and earlier cursors:
        //    newly allocated IDs are ALWAYS >= 200_000 and use dedicated NOTIFICATION_TAG
        for (legacyCursor in listOf(0, -1, 41_001, 41_002, 42_000, 50_000, 100_000, 141_999, 199_999)) {
            val nextId = NotificationDeepLinkIds.nextPostingId(legacyCursor)
            assertEquals(
                "Cursor $legacyCursor must jump to POSTING_ID_MIN (200_000) above legacy v2.3.5 range",
                NotificationDeepLinkIds.POSTING_ID_MIN,
                nextId
            )
            assertTrue(nextId >= 200_000)
            assertTrue(nextId > NotificationDeepLinkIds.LEGACY_V235_ID_MAX)
        }
        assertEquals(
            NotificationDeepLinkIds.POSTING_ID_MIN,
            NotificationDeepLinkIds.nextPostingId(NotificationDeepLinkIds.POSTING_ID_MAX)
        )
        assertEquals(
            NotificationDeepLinkIds.POSTING_ID_MIN,
            NotificationDeepLinkIds.nextPostingId(Int.MAX_VALUE)
        )
        for (id in listOf(wideA, wideB, reused1, reused2, missing1, missing2, missing3)) {
            assertTrue(id.notificationId >= 200_000)
            assertNotEquals(0, id.notificationId)
            assertNotEquals(NotificationDeepLinkIds.FOREGROUND_NOTIFICATION_ID, id.notificationId)
            assertNotEquals(NotificationDeepLinkIds.BACKUP_FOREGROUND_NOTIFICATION_ID, id.notificationId)
            assertFalse(id.notificationId in 42_000..141_999)
            assertEquals(id.notificationId, id.requestCode)
            assertEquals("orange_hub_notif_v2", id.notificationTag)
        }

        // 5. Replay token strictly bounded <= 64 ASCII chars even with oversized nonce
        val tok = NotificationDeepLinkIds.buildReplayToken(200099, 9876543210123L, "x".repeat(200) + "!@#\$%")
        assertTrue(tok.length <= NotificationIntentSigner.MAX_REPLAY_TOKEN_LENGTH)
        assertTrue(NotificationIntentSigner.isValidReplayToken(tok))
    }

    // === 5. HMAC-SHA256 Provenance Verification & Bounded Replay Cache (R1 Major 1) ===

    @Test
    fun provenanceVerification_acceptsValidSignedIntentAndRejectsAllForgedOrWrongActionIntents() {
        val ctrl = NotificationDeepLinkController(baseOrigin)
        val target = "/#tab=photos&sub=albums&album=$sampleUuid"
        val token = NotificationDeepLinkIds.buildReplayToken(50001, 101L, "nonce-valid-1")
        val validMac = signTarget(target, 101L, token)

        val wrongKey = NotificationIntentSigner.generateKeyBytes()
        val forgedCases = listOf(
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 101L, null),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 101L, ""),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 101L, "deadbeef"),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 101L, "0".repeat(64)),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 101L, signTarget(target, 101L, token, wrongKey)),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, "/s/otherShare", token, 101L, validMac),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 102L, validMac),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, "p:50001:101:other", 101L, validMac),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, "/share/abc123", token, 101L, signTarget("/s/abc123", 101L, token)),
            ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, "t".repeat(65), 101L, validMac),
            ctrl.verifySignedIntent(testHmacKey, "android.intent.action.VIEW", target, token, 101L, validMac),
            ctrl.verifySignedIntent(testHmacKey, "android.intent.action.SEND", target, token, 101L, validMac),
            ctrl.verifySignedIntent(testHmacKey, "android.intent.action.SEND_MULTIPLE", target, token, 101L, validMac),
            ctrl.verifySignedIntent(testHmacKey, null, target, token, 101L, validMac)
        )
        for (res in forgedCases) {
            assertNull("Forged or wrong-action notification intent must be strictly rejected", res)
        }

        val forgedWarm = ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/hijack_99",
            explicitToken = token,
            eventId = 101L,
            providedMacHex = "0".repeat(64),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertEquals(NotificationDispatchActionType.NONE, forgedWarm.action)
        assertNull(ctrl.peekPendingTarget())
        assertEquals(0, ctrl.consumedTokenCount())

        val verified = ctrl.verifySignedIntent(testHmacKey, actionOpenNotif, target, token, 101L, validMac)
        assertNotNull(verified)
        assertEquals(target, verified!!.canonicalPath)
    }

    @Test
    fun replayCache_strictlyEnforcesTokenLengthEntryCountAndUtf8ByteBudget() {
        val ctrl = NotificationDeepLinkController(baseOrigin)
        ctrl.beginNavigation("$baseOrigin/")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        for (i in 1..60) {
            val tok = "p:${200000 + i}:$i:${"a".repeat(45)}"
            assertTrue(tok.length <= 64)
            val mac = signTarget("/s/share_$i", i.toLong(), tok)
            val dec = ctrl.onWarmStartSignedNotificationIntent(
                hmacKey = testHmacKey,
                action = actionOpenNotif,
                rawTarget = "/s/share_$i",
                explicitToken = tok,
                eventId = i.toLong(),
                providedMacHex = mac,
                liveWebViewUrl = "$baseOrigin/",
                webViewLoading = false
            )
            assertEquals(NotificationDispatchActionType.DISPATCH_TO_WEBVIEW, dec.action)
        }
        assertTrue(ctrl.consumedTokenCount() <= 32)
        assertTrue(ctrl.consumedTokensByteSize() <= 2048)
        assertFalse(ctrl.hasConsumedToken("p:200001:1:${"a".repeat(45)}"))
        assertTrue(ctrl.hasConsumedToken("p:200060:60:${"a".repeat(45)}"))

        val tightCtrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            maxConsumedTokens = 32,
            maxConsumedTokensBytes = 128
        )
        val oversizedAndBadTokens = listOf(
            "x".repeat(65),
            "bad token with spaces",
            "n:1:${"b".repeat(40)}",
            "n:2:${"c".repeat(40)}",
            "n:3:${"d".repeat(40)}",
            "n:4:${"e".repeat(40)}"
        )
        tightCtrl.restoreSavedState(
            NotificationDeepLinkSavedState(
                pendingTargetPath = null,
                consumedTokens = oversizedAndBadTokens
            )
        )
        assertTrue(tightCtrl.consumedTokensByteSize() <= 128)
        assertEquals(2, tightCtrl.consumedTokenCount())
        assertFalse(tightCtrl.hasConsumedToken("x".repeat(65)))
        assertFalse(tightCtrl.hasConsumedToken("n:1:${"b".repeat(40)}"))
        assertTrue(tightCtrl.hasConsumedToken("n:3:${"d".repeat(40)}"))
        assertTrue(tightCtrl.hasConsumedToken("n:4:${"e".repeat(40)}"))
    }

    // === 6. Genuine Post-Boot Settlement, Positive Guest Share Content & Async Promise Ack (R3 Major 1 / R4) ===

    @Test
    fun dispatcher_buildsDocTokenStampPostBootWaitGuestShareAndAsyncAckScripts() {
        val stamp = NotificationDeepLinkDispatcher.buildStampDocTokenScript("d1_1_tokA")
        assertTrue(stamp.contains(NotificationDeepLinkDispatcher.DOC_TOKEN_SYMBOL))
        assertTrue(stamp.contains("d1_1_tokA"))

        val script = NotificationDeepLinkDispatcher.buildDispatchScript(
            dispatchId = "d_1_1_1",
            canonicalPath = "/#tab=photos&sub=albums&album=$sampleUuid",
            expectedDocToken = "d1_1_tokA",
            confirmColdStartTarget = false
        )
        assertTrue(script.contains(NotificationDeepLinkDispatcher.DOC_TOKEN_SYMBOL))
        assertTrue(script.contains("window[docSym]!==docTok"))
        assertTrue(script.contains("window.__onNotificationDeepLink__"))
        assertTrue(script.contains("hasBootLoader"))
        assertTrue(script.contains("isBootSettled"))
        assertTrue(script.contains("hasShareCardContent"))
        assertTrue(script.contains("hasShareLoadError"))
        assertTrue(script.contains("hasShareTerminalError"))
        assertTrue(script.contains("isPublicShareContentReady"))
        assertTrue(script.contains("isTargetCurrentSharePage"))
        assertTrue(script.contains("isSettledAuthGateDom"))
        assertTrue(script.contains("hasFreshPendingForTarget"))
        assertTrue(script.contains("typeof res.then==='function'"))
        assertTrue(script.contains("res.then("))
        assertTrue(script.contains("Symbol.for("))
        assertTrue(script.contains("'awaiting_boot'"))
        assertTrue(script.contains("'pending'"))
        assertTrue(script.contains("'accepted'"))
        assertTrue(script.contains("'accepted_unauthenticated'"))
        assertTrue(script.contains("'rejected'"))
        assertTrue(script.contains("'no_router'"))
        assertTrue(script.contains("'stale'"))
        assertTrue(script.contains("'error'"))

        val probeScript = NotificationDeepLinkDispatcher.buildHealthyHubDocumentProbeScript(baseOrigin)
        assertTrue(probeScript.contains("chrome-error://"))
        assertTrue(probeScript.contains("__onNotificationDeepLink__"))
        assertTrue(probeScript.contains("__FAMILY_HUB_BOOT__"))
        assertTrue(probeScript.contains("'healthy'"))
        assertTrue(probeScript.contains("'unhealthy'"))
        assertTrue(NotificationDeepLinkDispatcher.parseHealthyHubDocumentProbeResult("\"healthy\""))
        assertFalse(NotificationDeepLinkDispatcher.parseHealthyHubDocumentProbeResult("\"unhealthy\""))
        assertFalse(NotificationDeepLinkDispatcher.parseHealthyHubDocumentProbeResult(null))

        val pollScript = NotificationDeepLinkDispatcher.buildPollDispatchScript(
            dispatchId = "d_1_1_1",
            canonicalPath = "/#tab=photos&sub=albums&album=$sampleUuid",
            expectedDocToken = "d1_1_tokA",
            confirmColdStartTarget = true
        )
        assertTrue(pollScript.contains("window[docSym]!==docTok"))
        assertTrue(pollScript.contains("awaiting_boot"))
        assertTrue(pollScript.contains("isBootSettled"))
        assertTrue(pollScript.contains("isPublicShareContentReady"))
        assertTrue(pollScript.contains("isTargetCurrentSharePage"))
        assertTrue(pollScript.contains("'stale'"))
        assertTrue(pollScript.contains("delete slots[id]"))

        val hostile = NotificationDeepLinkDispatcher.buildDispatchScript(
            dispatchId = "d_1_1_2",
            canonicalPath = "');alert('<script>');//\u2028\u2029",
            expectedDocToken = "d1_1_tokA"
        )
        assertFalse(hostile.contains("<script>"))
        assertTrue(hostile.contains("\\u003cscript\\u003e"))
        assertTrue(hostile.contains("\\u2028"))
        assertTrue(hostile.contains("\\u2029"))

        assertEquals(NotificationJsDispatchStatus.AWAITING_BOOT, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"awaiting_boot\""))
        assertEquals(NotificationJsDispatchStatus.PENDING, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"pending\""))
        assertEquals(NotificationJsDispatchStatus.ACCEPTED, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"accepted\""))
        assertEquals(NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"accepted_unauthenticated\""))
        assertEquals(NotificationJsDispatchStatus.REJECTED, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"rejected\""))
        assertEquals(NotificationJsDispatchStatus.NO_ROUTER, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"no_router\""))
        assertEquals(NotificationJsDispatchStatus.STALE, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"stale\""))
        assertEquals(NotificationJsDispatchStatus.ERROR, NotificationDeepLinkDispatcher.parseJsDispatchResult("\"error\""))
        assertEquals(NotificationJsDispatchStatus.ERROR, NotificationDeepLinkDispatcher.parseJsDispatchResult(null))
        assertEquals(NotificationJsDispatchStatus.ERROR, NotificationDeepLinkDispatcher.parseJsDispatchResult("null"))
    }

    @Test
    fun controller_handlesAsyncPromisePollingRouterRejectionAndPreservesPendingOnNoRouterUntilFallbackConfirms() {
        val ctrl = NotificationDeepLinkController(baseOrigin)
        val target = "/s/share_async_1"
        val tok = "p:50010:601:async"
        val mac = signTarget(target, 601L, tok)

        ctrl.beginNavigation("$baseOrigin/")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))

        val warm = ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = target,
            explicitToken = tok,
            eventId = 601L,
            providedMacHex = mac,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertEquals(NotificationDispatchActionType.DISPATCH_TO_WEBVIEW, warm.action)

        // 1. Async Promise still pending -> CONTINUE_POLLING, keeps pendingTarget & active ticket
        val ticket1 = ctrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")!!
        val poll1 = ctrl.onJsDispatchResult(ticket1, NotificationJsDispatchStatus.PENDING, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.CONTINUE_POLLING, poll1.action)
        assertTrue(ctrl.isTicketStillActive(ticket1))
        assertEquals(target, ctrl.peekPendingTarget()?.canonicalPath)

        // 2. Promise resolves to false (REJECTED) -> NEVER treated as COMPLETED, keeps pendingTarget
        val rejOutcome = ctrl.onJsDispatchResult(ticket1, NotificationJsDispatchStatus.REJECTED, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.KEEP_PENDING_ON_REJECTED, rejOutcome.action)
        assertEquals(target, ctrl.peekPendingTarget()?.canonicalPath)

        // 3. NO_ROUTER -> FALLBACK_LOAD_URL while KEEPING pendingTarget until fallback confirms!
        val ticket2 = ctrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")!!
        val noRouter1 = ctrl.onJsDispatchResult(ticket2, NotificationJsDispatchStatus.NO_ROUTER, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.FALLBACK_LOAD_URL, noRouter1.action)
        assertEquals("$baseOrigin$target", noRouter1.target?.canonicalUrl)
        assertNotNull("NO_ROUTER must NOT clear pendingTarget before fallback confirms!", ctrl.peekPendingTarget())

        // Fallback load hits an error -> pendingTarget MUST still be preserved!
        ctrl.beginNavigation("$baseOrigin$target")
        assertTrue(ctrl.onMainFrameTransportError("$baseOrigin$target", "$baseOrigin$target"))
        assertEquals(target, ctrl.peekPendingTarget()?.canonicalPath)

        // Retry fallback load -> commits, but suppose router is STILL absent -> MUST NOT loop infinitely!
        ctrl.beginNavigation("$baseOrigin$target")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin$target", "$baseOrigin$target"))
        val ticket3 = ctrl.prepareJsDispatch("$baseOrigin$target", "$baseOrigin$target")!!
        assertTrue(ticket3.confirmRouterOnly)
        val noRouter2 = ctrl.onJsDispatchResult(ticket3, NotificationJsDispatchStatus.NO_ROUTER, "$baseOrigin$target")
        assertEquals(
            "Second NO_ROUTER for same tap must NOT loop FALLBACK_LOAD_URL",
            NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR,
            noRouter2.action
        )
        assertEquals(target, ctrl.peekPendingTarget()?.canonicalPath)

        // Finally a healthy page commits and router resolves true -> PENDING -> ACCEPTED clears pendingTarget!
        ctrl.beginNavigation("$baseOrigin$target")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin$target", "$baseOrigin$target"))
        val ticket4 = ctrl.prepareJsDispatch("$baseOrigin$target", "$baseOrigin$target")!!
        assertEquals(
            NotificationJsCallbackAction.CONTINUE_POLLING,
            ctrl.onJsDispatchResult(ticket4, NotificationJsDispatchStatus.PENDING, "$baseOrigin$target").action
        )
        val ok = ctrl.onJsDispatchResult(ticket4, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin$target")
        assertEquals(NotificationJsCallbackAction.COMPLETED, ok.action)
        assertNull("Pending target cleared ONLY after confirmed router ACCEPTED", ctrl.peekPendingTarget())
    }

    // === 7. URL-Correlated Main-Frame Errors & onPageFinished Document Identity (R3 Major 2) ===

    @Test
    fun controller_rejectsStaleErrorsAndMismatchedPageFinishedAndLiveUrlDrift() {
        val ctrl = NotificationDeepLinkController(baseOrigin)
        val targetA = "/#tab=photos&sub=albums&album=$sampleUuid"
        val tokA = "p:50020:401:nonce-a"
        val macA = signTarget(targetA, 401L, tokA)

        val cold = ctrl.onColdStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = targetA,
            explicitToken = tokA,
            eventId = 401L,
            providedMacHex = macA,
            restoredFromSavedState = false
        )
        assertEquals(NotificationDispatchActionType.QUEUE_PENDING_AND_LOAD_TARGET, cold.action)

        // Load 1 (/s/old) superseded by Load 2 (/s/new)
        ctrl.beginNavigation("$baseOrigin/s/old")
        ctrl.beginNavigation("$baseOrigin/s/new")

        // Stale transport & HTTP errors for /s/old MUST be rejected and NOT poison Load 2!
        assertFalse(
            "Stale transport error for superseded /s/old must be ignored",
            ctrl.onMainFrameTransportError("$baseOrigin/s/old", "$baseOrigin/s/new")
        )
        assertFalse(ctrl.isCurrentNavigationFailed())

        assertFalse(
            "Stale HTTP 502 error for superseded /s/old must be ignored",
            ctrl.onMainFrameHttpError(502, "$baseOrigin/s/old", "$baseOrigin/s/new")
        )
        assertFalse(ctrl.isCurrentNavigationFailed())

        // Stale onPageFinished where url != liveWebViewUrl MUST be rejected
        assertFalse(
            "Mismatched onPageFinished(old) vs liveWebViewUrl(new) must be rejected",
            ctrl.onPageFinishedObserved(liveWebViewUrl = "$baseOrigin/s/new", pageFinishedUrl = "$baseOrigin/s/old")
        )
        assertNull(ctrl.currentCommittedDocumentUrl())

        // Stale onPageFinished where both url & view.url are still /s/old while activeLoadUrl is /s/new MUST be rejected!
        assertFalse(
            "Stale onPageFinished(/s/old) while activeLoadUrl is /s/new must be rejected",
            ctrl.onPageFinishedObserved(liveWebViewUrl = "$baseOrigin/s/old", pageFinishedUrl = "$baseOrigin/s/old")
        )
        assertNull(ctrl.currentCommittedDocumentUrl())

        // Correlated HTTP 502 for /s/new IS recorded and blocks dispatch
        assertTrue(ctrl.onMainFrameHttpError(502, "$baseOrigin/s/new", "$baseOrigin/s/new"))
        assertTrue(ctrl.isCurrentNavigationFailed())
        assertNull(ctrl.prepareJsDispatch("$baseOrigin/s/new", "$baseOrigin/s/new"))
        assertNotNull(ctrl.peekPendingTarget())

        // Load 3 (/) commits cleanly (allowing SPA hash difference on same document)
        val gen3 = ctrl.beginNavigation("$baseOrigin/")
        assertFalse(ctrl.isCurrentNavigationFailed())
        assertTrue(
            "SPA hash difference on same document must correlate cleanly",
            ctrl.onPageFinishedObserved(liveWebViewUrl = "$baseOrigin/#tab=store", pageFinishedUrl = "$baseOrigin/")
        )
        assertEquals("$baseOrigin/#tab=store", ctrl.currentCommittedDocumentUrl())

        // Untrusted LIVE URL rejected even when pageFinishedUrl is trusted
        assertNull(ctrl.prepareJsDispatch("$baseOrigin/a/some-artifact/", "$baseOrigin/"))
        assertNull(ctrl.prepareJsDispatch("https://evil.com/", "$baseOrigin/"))

        // Prepare dispatch ticket on gen 3
        val ticket1 = ctrl.prepareJsDispatch("$baseOrigin/#tab=store", "$baseOrigin/")!!
        assertEquals(gen3, ticket1.generation)

        // If liveWebViewUrl drifted to an untrusted or unrelated document before async ack arrives -> DISCARD_STALE!
        val driftOutcome = ctrl.onJsDispatchResult(
            ticket = ticket1,
            status = NotificationJsDispatchStatus.ACCEPTED,
            liveWebViewUrl = "$baseOrigin/a/untrusted-artifact/"
        )
        assertEquals(NotificationJsCallbackAction.DISCARD_STALE, driftOutcome.action)
        assertEquals("Drifted live URL must NOT clear pending target", targetA, ctrl.peekPendingTarget()?.canonicalPath)

        // Superseded navigation & newer notification targetB -> stale callback discarded
        val ticket2 = ctrl.prepareJsDispatch("$baseOrigin/#tab=store", "$baseOrigin/")!!
        ctrl.beginNavigation("$baseOrigin/")
        val targetB = "/s/newer_share_402"
        val tokB = "p:50021:402:nonce-b"
        val macB = signTarget(targetB, 402L, tokB)
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = targetB,
            explicitToken = tokB,
            eventId = 402L,
            providedMacHex = macB,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = true,
            loadingUrl = "$baseOrigin/"
        )
        assertEquals(
            NotificationJsCallbackAction.DISCARD_STALE,
            ctrl.onJsDispatchResult(ticket2, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/").action
        )
        assertEquals(targetB, ctrl.peekPendingTarget()?.canonicalPath)

        // Clean commit & accepted ack clears targetB; recreation never replays consumed tokens
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val ticket3 = ctrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")!!
        assertEquals(
            NotificationJsCallbackAction.COMPLETED,
            ctrl.onJsDispatchResult(ticket3, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/").action
        )
        assertNull(ctrl.peekPendingTarget())

        val saved = ctrl.exportSavedState()
        val recreated = NotificationDeepLinkController(baseOrigin)
        recreated.restoreSavedState(saved)
        val replay = recreated.onColdStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = targetA,
            explicitToken = tokA,
            eventId = 401L,
            providedMacHex = macA,
            restoredFromSavedState = true
        )
        assertEquals(NotificationDispatchActionType.NONE, replay.action)
        assertNull(recreated.peekPendingTarget())
    }

    @Test
    fun controller_distinguishesReloadOfSameUrlSupportsSpaReplaceStateFailsClosedOnNullAndTightensAuthTransitions() {
        var docSeq = 0
        val ctrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            docTokenGenerator = {
                docSeq += 1
                "nonce$docSeq"
            }
        )

        // 1. Two successive full loads of the EXACT same URL (https://origin/ -> reload https://origin/):
        //    each commit mints a distinct committedDocToken & activeMainFrameLoadId so stale callbacks
        //    and late errors from Load #1 are 100% rejected!
        ctrl.beginNavigation("$baseOrigin/")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val docToken1 = ctrl.currentCommittedDocToken()!!
        val loadId1 = ctrl.currentMainFrameLoadId()

        val tok1 = "p:200025:410:same-url-reload"
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/reload_share",
            explicitToken = tok1,
            eventId = 410L,
            providedMacHex = signTarget("/s/reload_share", 410L, tok1),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        val ticketLoad1 = ctrl.prepareJsDispatch("$baseOrigin/")!!
        assertEquals(docToken1, ticketLoad1.expectedDocToken)
        assertEquals(loadId1, ticketLoad1.mainFrameLoadId)

        // Full reload of the exact same URL https://origin/
        ctrl.beginNavigation("$baseOrigin/")
        assertNull("committedDocToken must be cleared while Load #2 is in progress", ctrl.currentCommittedDocToken())
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val docToken2 = ctrl.currentCommittedDocToken()!!
        assertNotEquals("Reload of same URL MUST mint a brand-new committedDocToken", docToken1, docToken2)
        assertTrue(ctrl.currentMainFrameLoadId() > loadId1)

        // Stale async ack from Load #1 (same URL!) MUST be rejected as DISCARD_STALE
        assertEquals(
            NotificationJsCallbackAction.DISCARD_STALE,
            ctrl.onJsDispatchResult(ticketLoad1, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/").action
        )
        assertEquals("/s/reload_share", ctrl.peekPendingTarget()?.canonicalPath)

        // Late error for https://origin/ arriving AFTER Load #2 committed cleanly MUST be ignored!
        assertFalse(
            "Late transport error after clean commit must NOT fail committed document",
            ctrl.onMainFrameTransportError("$baseOrigin/", "$baseOrigin/")
        )
        assertFalse(ctrl.isCurrentNavigationFailed())

        // 2. Null liveWebViewUrl in onJsDispatchResult MUST fail closed (DISCARD_STALE), NEVER skip validation!
        val ticketLoad2 = ctrl.prepareJsDispatch("$baseOrigin/")!!
        assertEquals(
            NotificationJsCallbackAction.DISCARD_STALE,
            ctrl.onJsDispatchResult(ticketLoad2, NotificationJsDispatchStatus.ACCEPTED, null).action
        )
        assertEquals("/s/reload_share", ctrl.peekPendingTarget()?.canonicalPath)

        // 3. SPA history.replaceState compatibility:
        //    Document commits at /?tab=photos, then app.js strips query via history.replaceState to / or /#tab=photos.
        //    Same committedDocToken + trusted same-origin liveWebViewUrl MUST succeed seamlessly!
        ctrl.beginNavigation("$baseOrigin/?tab=photos")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/?tab=photos", "$baseOrigin/?tab=photos"))
        val spaDocToken = ctrl.currentCommittedDocToken()!!

        // app.js ran history.replaceState(..., "", "/") -> liveWebViewUrl is now https://origin/
        val ticketAfterReplace = ctrl.prepareJsDispatch("$baseOrigin/")
        assertNotNull("Warm dispatch after same-document history.replaceState must succeed", ticketAfterReplace)
        assertEquals(spaDocToken, ticketAfterReplace!!.expectedDocToken)
        // app.js navigates via history.replaceState to /#tab=photos while async ack settles
        val replaceOutcome = ctrl.onJsDispatchResult(
            ticketAfterReplace,
            NotificationJsDispatchStatus.ACCEPTED,
            "$baseOrigin/#tab=photos"
        )
        assertEquals(NotificationJsCallbackAction.COMPLETED, replaceOutcome.action)
        assertNull(ctrl.peekPendingTarget())

        // 4. Tightened auth-route transition matching:
        //    Committing /auth/..., /login..., /oauth/..., /api/... MUST NOT release mobileOAuthInFlight or mint docToken!
        val store = InMemoryDeferredStore()
        val authCtrl = NotificationDeepLinkController(baseOrigin = baseOrigin, deferredStore = store)
        authCtrl.onMobileOAuthStarted()
        val tokAuth = "p:200026:411:auth-tight"
        authCtrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/post_auth_only",
            explicitToken = tokAuth,
            eventId = 411L,
            providedMacHex = signTarget("/s/post_auth_only", 411L, tokAuth),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        authCtrl.onMobileOAuthCallbackReceived()
        authCtrl.beginNavigation("$baseOrigin/api/family/mobile/exchange?code=abc")

        // Intermediate auth routes MUST NOT release OAuth latch or mint a dispatchable doc token
        for (authHop in listOf("$baseOrigin/auth/callback", "$baseOrigin/login", "$baseOrigin/api/family/auth/start")) {
            assertTrue(authCtrl.onPageFinishedObserved(authHop, authHop))
            assertTrue("Auth hop $authHop must NOT release mobileOAuthInFlight", authCtrl.isMobileOAuthInFlight())
            assertNull("Auth hop $authHop must NOT mint committedDocToken", authCtrl.currentCommittedDocToken())
            assertNull(authCtrl.prepareJsDispatch(authHop, authHop))
        }

        // Off-origin or null URLs fail closed in onPageFinishedObserved
        assertFalse(authCtrl.onPageFinishedObserved(null, "$baseOrigin/"))
        assertFalse(authCtrl.onPageFinishedObserved("https://evil.com/", "https://evil.com/"))
        assertTrue(authCtrl.isMobileOAuthInFlight())

        // Committing the expected post-auth Hub destination '/' releases OAuth & mints fresh docToken!
        assertTrue(authCtrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertFalse(authCtrl.isMobileOAuthInFlight())
        assertFalse(authCtrl.isPendingAwaitingAuth())
        assertNotNull(authCtrl.currentCommittedDocToken())
        assertNotNull(authCtrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/"))
    }

    // === 8. Single-Source NotificationPrefs Deferred OAuth Persistence, Reconciliation & Full Cancel Cleanup (R3 Major 3 / R4) ===

    @Test
    fun controller_persistsDeferredOAuthTargetAcrossActivityDestructionAndRecreationWithEmptySessionStorage() {
        var nowMs = 1_700_000_000_000L
        val store = InMemoryDeferredStore()

        // --- Process / Activity Instance 1: Logged out, user taps notification BEFORE OAuth starts ---
        val ctrl1 = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs },
            loginAttemptIdGenerator = { "oauth-attempt-1" }
        )
        ctrl1.beginNavigation("$baseOrigin/")
        assertTrue(ctrl1.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))

        val target = "/s/private_family_doc"
        val tok = "p:50030:701:oauth-pre"
        val mac = signTarget(target, 701L, tok)
        val warm = ctrl1.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = target,
            explicitToken = tok,
            eventId = 701L,
            providedMacHex = mac,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertEquals(NotificationDispatchActionType.DISPATCH_TO_WEBVIEW, warm.action)

        // Unauthenticated WebView stashes in sessionStorage and returns ACCEPTED_UNAUTHENTICATED
        val t1 = ctrl1.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")!!
        val deferOutcome = ctrl1.onJsDispatchResult(
            t1,
            NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED,
            "$baseOrigin/"
        )
        assertEquals(NotificationJsCallbackAction.DEFER_UNAUTHENTICATED, deferOutcome.action)
        assertEquals("Native pendingTarget MUST remain set when unauthenticated!", target, ctrl1.peekPendingTarget()?.canonicalPath)
        assertTrue(ctrl1.isPendingAwaitingAuth())
        assertNotNull("Deferred OAuth record MUST be persisted natively in store!", store.record)
        assertEquals(target, store.record!!.canonicalTarget)
        assertEquals(tok, store.record!!.replayToken)
        assertEquals("oauth-attempt-1", store.record!!.loginAttemptId)

        // While still logged out, prepareJsDispatch does NOT spam-dispatch
        assertNull(ctrl1.prepareJsDispatch("$baseOrigin/", "$baseOrigin/"))

        // User starts Mobile OAuth Custom Tab
        ctrl1.onMobileOAuthStarted()
        assertTrue(ctrl1.isMobileOAuthInFlight())
        assertEquals("oauth-attempt-1", store.record!!.loginAttemptId)

        // --- Android DESTROYS MainActivity and RECREATES it with savedInstanceState == null ---
        //     to deliver familyhub://auth-callback?code=XYZ (fresh WebView with EMPTY sessionStorage!)
        nowMs += 45_000L // 45s later (well within 10 min TTL)
        val ctrl2 = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        ctrl2.restoreSavedState(null)
        assertEquals(target, ctrl2.peekPendingTarget()?.canonicalPath)
        assertTrue("Replay token from persisted store must be marked consumed", ctrl2.hasConsumedToken(tok))
        assertTrue("Restored deferred target waits for auth completion before dispatching", ctrl2.isPendingAwaitingAuth())

        // familyhub://auth-callback arrives (onCreate / handleIncomingIntent) -> takes precedence over saved URL
        ctrl2.onMobileOAuthCallbackReceived()
        assertTrue(ctrl2.isMobileOAuthInFlight())
        assertFalse("onResume during active callback must NOT cancel OAuth", ctrl2.onActivityResumed())

        // Fresh WebView loads /api/family/mobile/exchange?code=XYZ
        val exchangeUrl = "$baseOrigin/api/family/mobile/exchange?code=XYZ"
        ctrl2.beginNavigation(exchangeUrl)
        assertTrue(ctrl2.onPageFinishedObserved(exchangeUrl, exchangeUrl))
        assertTrue(ctrl2.isMobileOAuthInFlight())
        assertNull(ctrl2.prepareJsDispatch(exchangeUrl, exchangeUrl))

        // Exchange 302-redirects to authenticated Hub page '/' (correlated redirect transition!)
        assertTrue(ctrl2.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertFalse(ctrl2.isMobileOAuthInFlight())
        assertFalse(ctrl2.isPendingAwaitingAuth())

        // Now real router dispatch runs on authenticated Hub page (empty sessionStorage!)
        val postAuthTicket = ctrl2.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")
        assertNotNull("Restored deferred OAuth target MUST dispatch after auth completes", postAuthTicket)
        assertEquals(target, postAuthTicket!!.target.canonicalPath)
        assertEquals(1, store.record!!.deliveryAttempts)

        // Async router settles true -> clears BOTH in-memory pendingTarget AND persisted native store!
        assertEquals(
            NotificationJsCallbackAction.CONTINUE_POLLING,
            ctrl2.onJsDispatchResult(postAuthTicket, NotificationJsDispatchStatus.PENDING, "$baseOrigin/").action
        )
        assertNotNull("Store must NOT be cleared while Promise is still pending", store.record)
        val done = ctrl2.onJsDispatchResult(postAuthTicket, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.COMPLETED, done.action)
        assertNull(ctrl2.peekPendingTarget())
        assertNull("Persisted deferred OAuth record MUST be cleared after confirmed ACCEPTED", store.record)
    }

    @Test
    fun controller_handlesTapDuringOAuthRecreationTtlExpiryBoundedAttemptsLogoutAndCancel() {
        var nowMs = 1_700_000_000_000L
        val store = InMemoryDeferredStore()

        // 1. Tap arrives WHILE Mobile OAuth Custom Tab is ALREADY in flight -> persisted immediately
        val ctrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs },
            loginAttemptIdGenerator = { "oauth-attempt-2" }
        )
        ctrl.onMobileOAuthStarted()
        val target = "/#tab=photos&sub=albums&album=$sampleUuid"
        val tok = "p:50031:702:in-flight"
        val mac = signTarget(target, 702L, tok)
        val queued = ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = target,
            explicitToken = tok,
            eventId = 702L,
            providedMacHex = mac,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertEquals(NotificationDispatchActionType.QUEUE_PENDING_WAIT_FOR_PAGE, queued.action)
        assertNotNull(store.record)
        assertEquals("oauth-attempt-2", store.record!!.loginAttemptId)

        // 2. TTL expiry (> 10 minutes) automatically drops expired record on restore!
        nowMs += NotificationDeepLinkController.DEFERRED_OAUTH_TTL_MS + 1_000L
        val afterExpiry = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        afterExpiry.restoreSavedState(null)
        assertNull("Expired deferred OAuth target must be dropped", afterExpiry.peekPendingTarget())
        assertNull("Expired deferred OAuth target must be cleared from store", store.record)

        // 3. Bounded delivery attempts prevent infinite retry loops if post-auth delivery keeps failing
        val ctrlBounded = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs },
            loginAttemptIdGenerator = { "oauth-attempt-3" }
        )
        ctrlBounded.onMobileOAuthStarted()
        val tok3 = "p:50032:703:bounded"
        val mac3 = signTarget("/s/bounded_share", 703L, tok3)
        ctrlBounded.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/bounded_share",
            explicitToken = tok3,
            eventId = 703L,
            providedMacHex = mac3,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        ctrlBounded.onMobileOAuthCallbackReceived()
        ctrlBounded.beginNavigation("$baseOrigin/api/family/mobile/exchange?code=1")
        assertTrue(ctrlBounded.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))

        for (attempt in 1..NotificationDeepLinkController.MAX_DEFERRED_DELIVERY_ATTEMPTS) {
            val t = ctrlBounded.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")
            assertNotNull("Attempt $attempt should be allowed", t)
            ctrlBounded.onJsDispatchResult(t!!, NotificationJsDispatchStatus.ERROR, "$baseOrigin/")
        }
        assertNull(
            "Attempts beyond MAX_DEFERRED_DELIVERY_ATTEMPTS must drop and clear deferred target",
            ctrlBounded.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")
        )
        assertNull(ctrlBounded.peekPendingTarget())
        assertNull(store.record)

        // 4. Explicit logout / account change clears persisted deferred OAuth record immediately
        val ctrlLogout = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        ctrlLogout.onMobileOAuthStarted()
        val tok4 = "p:50033:704:logout"
        ctrlLogout.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/logout_clear",
            explicitToken = tok4,
            eventId = 704L,
            providedMacHex = signTarget("/s/logout_clear", 704L, tok4),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertNotNull(store.record)
        ctrlLogout.onLogoutOrAccountChanged()
        assertNull(ctrlLogout.peekPendingTarget())
        assertNull(store.record)
        assertFalse(ctrlLogout.isMobileOAuthInFlight())

        // 5. Explicit OAuth cancel (onResume returning from Custom Tab without familyhub://auth-callback)
        //    clears BOTH in-memory state AND persisted NotificationPrefs store!
        val ctrlCancel = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        ctrlCancel.beginNavigation("$baseOrigin/")
        assertTrue(ctrlCancel.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        ctrlCancel.onMobileOAuthStarted()
        val tok5 = "p:200034:705:cancel"
        ctrlCancel.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/#tab=photos&sub=timeline",
            explicitToken = tok5,
            eventId = 705L,
            providedMacHex = signTarget("/#tab=photos&sub=timeline", 705L, tok5),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertNotNull(store.record)
        assertTrue(ctrlCancel.isMobileOAuthInFlight())
        assertTrue(ctrlCancel.isPendingAwaitingAuth())

        // User returns from Custom Tab without auth-callback -> onActivityResumed() cancels & clears everything!
        assertTrue(ctrlCancel.onActivityResumed())
        assertFalse(ctrlCancel.isMobileOAuthInFlight())
        assertFalse(ctrlCancel.isMobileOAuthCallbackActive())
        assertFalse(ctrlCancel.isPendingAwaitingAuth())
        assertNull("OAuth cancel via onResume must clear in-memory pendingTarget", ctrlCancel.peekPendingTarget())
        assertNull("OAuth cancel via onResume must clear persisted NotificationPrefs record", store.record)
        assertNull(ctrlCancel.prepareJsDispatch("$baseOrigin/"))

        // Explicit onMobileOAuthCancelled() also clears both memory and store
        ctrlCancel.onMobileOAuthStarted()
        val tok5b = "p:200035:706:cancel-explicit"
        ctrlCancel.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/explicit_cancel",
            explicitToken = tok5b,
            eventId = 706L,
            providedMacHex = signTarget("/s/explicit_cancel", 706L, tok5b),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertNotNull(store.record)
        ctrlCancel.onMobileOAuthCancelled()
        assertFalse(ctrlCancel.isMobileOAuthInFlight())
        assertFalse(ctrlCancel.isPendingAwaitingAuth())
        assertNull(ctrlCancel.peekPendingTarget())
        assertNull(store.record)

        // Explicit non-notification navigation clears parked deferred target
        val tok5c = "p:200036:707:non-notif-nav"
        ctrlCancel.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/parked_then_nav",
            explicitToken = tok5c,
            eventId = 707L,
            providedMacHex = signTarget("/s/parked_then_nav", 707L, tok5c),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        val tPark = ctrlCancel.prepareJsDispatch("$baseOrigin/")!!
        assertEquals(
            NotificationJsCallbackAction.DEFER_UNAUTHENTICATED,
            ctrlCancel.onJsDispatchResult(tPark, NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED, "$baseOrigin/").action
        )
        assertNotNull(store.record)
        ctrlCancel.onExplicitNonNotificationNavigation()
        assertNull(ctrlCancel.peekPendingTarget())
        assertNull(store.record)

        // Hash-only fragment helper
        assertTrue(NotificationDeepLinkController.isSameDocumentFragmentChange("$baseOrigin/", "$baseOrigin/#tab=photos&sub=timeline"))
        assertFalse(NotificationDeepLinkController.isSameDocumentFragmentChange("$baseOrigin/", "$baseOrigin/s/abc123"))
    }

    @Test
    fun controller_enforcesNotificationPrefsAsSingleSourceOfTruthAgainstStaleSavedInstanceStateBundles() {
        var nowMs = 1_700_000_000_000L
        val store = InMemoryDeferredStore()

        // 0. exportSavedState() MUST NEVER save an OAuth-deferred target as a bare pendingTarget in savedInstanceState
        val ctrlExport = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs },
            loginAttemptIdGenerator = { "oauth-single-source" }
        )
        ctrlExport.beginNavigation("$baseOrigin/")
        assertTrue(ctrlExport.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val tok0 = "p:200050:801:export-check"
        ctrlExport.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/secret_oauth_target",
            explicitToken = tok0,
            eventId = 801L,
            providedMacHex = signTarget("/s/secret_oauth_target", 801L, tok0),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        val t0 = ctrlExport.prepareJsDispatch("$baseOrigin/")!!
        assertEquals(
            NotificationJsCallbackAction.DEFER_UNAUTHENTICATED,
            ctrlExport.onJsDispatchResult(t0, NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED, "$baseOrigin/").action
        )
        val exported = ctrlExport.exportSavedState()
        assertNull("Auth-deferred target must NEVER be exported as bare pendingTargetPath in bundle", exported.pendingTargetPath)
        assertTrue(exported.pendingIsAuthDeferred)
        assertNotNull(store.record)
        val originalSavedAt = store.record!!.savedAtMs

        // Re-starting OAuth 60s later MUST preserve original savedAtMs (never silently extend TTL)
        nowMs += 60_000L
        ctrlExport.onMobileOAuthStarted()
        assertEquals("Original savedAtMs TTL must be preserved on OAuth start", originalSavedAt, store.record!!.savedAtMs)
        assertNull(ctrlExport.exportSavedState().pendingTargetPath)

        // (a) Stale bundle + EXPIRED prefs record -> nothing restored & prefs cleared!
        val expiredTime = originalSavedAt + NotificationDeepLinkController.DEFERRED_OAUTH_TTL_MS + 5_000L
        val ctrlExpired = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { expiredTime }
        )
        ctrlExpired.restoreSavedState(
            NotificationDeepLinkSavedState(
                pendingTargetPath = "/s/secret_oauth_target",
                consumedTokens = listOf(tok0),
                mobileOAuthInFlight = false,
                loginAttemptId = null,
                pendingIsAuthDeferred = false,
                pendingSavedAtMs = expiredTime // Even a hostile/stale bundle claiming fresh timestamp!
            )
        )
        assertNull("Expired prefs record must discard even a stale bundle target", ctrlExpired.peekPendingTarget())
        assertNull("Expired prefs record must be cleared immediately", store.record)
        assertFalse(ctrlExpired.isPendingAwaitingAuth())

        // (b) Stale bundle + CLEARED/NULL prefs record after OAuth cancel -> nothing restored!
        val ctrlAfterCancel = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        for (staleBundle in listOf(
            NotificationDeepLinkSavedState(
                pendingTargetPath = "/s/cancelled_target",
                consumedTokens = emptyList(),
                mobileOAuthInFlight = true,
                loginAttemptId = "oauth-cancelled",
                pendingIsAuthDeferred = true,
                pendingSavedAtMs = nowMs
            ),
            NotificationDeepLinkSavedState(
                pendingTargetPath = "/s/cancelled_target",
                consumedTokens = emptyList(),
                mobileOAuthInFlight = false,
                loginAttemptId = "oauth-cancelled",
                pendingIsAuthDeferred = false,
                pendingSavedAtMs = nowMs
            ),
            NotificationDeepLinkSavedState(
                pendingTargetPath = "/s/cancelled_target",
                consumedTokens = emptyList(),
                mobileOAuthInFlight = false,
                loginAttemptId = null,
                pendingIsAuthDeferred = false,
                pendingSavedAtMs = 0L // Missing valid non-auth transient timestamp
            )
        )) {
            ctrlAfterCancel.restoreSavedState(staleBundle)
            assertNull("Cleared prefs + stale bundle must NEVER resurrect cancelled OAuth target", ctrlAfterCancel.peekPendingTarget())
        }

        // (c) Stale bundle + VALID prefs record -> pendingAwaitingAuth preserved as true with original savedAtMs!
        val validSavedAt = nowMs - 120_000L
        store.record = DeferredOAuthDeepLinkRecord(
            canonicalTarget = "/s/valid_deferred",
            replayToken = "p:200051:802:valid",
            savedAtMs = validSavedAt,
            loginAttemptId = "oauth-valid-802",
            deliveryAttempts = 0
        )
        val ctrlValid = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        ctrlValid.restoreSavedState(
            NotificationDeepLinkSavedState(
                pendingTargetPath = "/s/stale_bundle_other",
                consumedTokens = emptyList(),
                mobileOAuthInFlight = false,
                loginAttemptId = null,
                pendingIsAuthDeferred = false,
                pendingSavedAtMs = nowMs
            )
        )
        assertEquals("/s/valid_deferred", ctrlValid.peekPendingTarget()?.canonicalPath)
        assertTrue("pendingAwaitingAuth MUST be preserved as true on restore!", ctrlValid.isPendingAwaitingAuth())
        assertEquals(validSavedAt, ctrlValid.peekDeferredOAuthRecord()?.savedAtMs)
        ctrlValid.beginNavigation("$baseOrigin/")
        assertTrue(ctrlValid.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertNull("Parked deferred target MUST NOT dispatch without completing OAuth callback", ctrlValid.prepareJsDispatch("$baseOrigin/"))

        // (d) Genuine non-auth transient pending target (valid timestamp, no OAuth, null store) DOES restore across rotation
        store.record = null
        val ctrlTransient = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )
        ctrlTransient.restoreSavedState(
            NotificationDeepLinkSavedState(
                pendingTargetPath = "/s/transient_ok",
                consumedTokens = emptyList(),
                mobileOAuthInFlight = false,
                loginAttemptId = null,
                pendingIsAuthDeferred = false,
                pendingSavedAtMs = nowMs - 5_000L
            )
        )
        assertEquals("/s/transient_ok", ctrlTransient.peekPendingTarget()?.canonicalPath)
        assertFalse(ctrlTransient.isPendingAwaitingAuth())
    }

    // === 9. Hosted /a/* Artifact Isolation Outside Privileged WebView (Codex B1) ===

    @Test
    fun controller_routesHostedArtifactsToCustomTabNeverWebView() {
        val store = InMemoryDeferredStore()
        val ctrl = NotificationDeepLinkController(baseOrigin, deferredStore = store)
        val artPath = "/a/family-travel-2026/"
        val tok1 = "p:50040:301:nonce-art"
        val mac1 = signTarget(artPath, 301L, tok1)

        val coldArtifact = ctrl.onColdStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = artPath,
            explicitToken = tok1,
            eventId = 301L,
            providedMacHex = mac1,
            restoredFromSavedState = false
        )
        assertEquals(NotificationDispatchActionType.OPEN_CUSTOM_TAB, coldArtifact.action)
        assertEquals("$baseOrigin/a/family-travel-2026/", coldArtifact.target?.canonicalUrl)
        assertNull(ctrl.peekPendingTarget())
        assertNull(store.record)

        val artPath2 = "/a/weekend-plan/"
        val tok2 = "p:50041:302:nonce-art2"
        val mac2 = signTarget(artPath2, 302L, tok2)
        val warmArtifact = ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = artPath2,
            explicitToken = tok2,
            eventId = 302L,
            providedMacHex = mac2,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertEquals(NotificationDispatchActionType.OPEN_CUSTOM_TAB, warmArtifact.action)
        assertEquals("$baseOrigin/a/weekend-plan/", warmArtifact.target?.canonicalUrl)
    }

    // === 10. Round 5 Surgical Closures (R4-Major-1, R4-Major-2, R4-Major-4) ===

    @Test
    fun controller_prunesExpiredForegroundParkedTargetBeforeOAuthStartAndNeverRenewsSavedAtMs() {
        var nowMs = 1_700_100_000_000L
        val store = InMemoryDeferredStore()
        val ctrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs },
            loginAttemptIdGenerator = { "oauth-r5-m1" }
        )

        // Park target at login gate at t = 0
        ctrl.beginNavigation("$baseOrigin/")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val tok = "p:200101:901:fg-expire"
        val mac = signTarget("/#tab=photos&sub=albums", 901L, tok)
        assertEquals(
            NotificationDispatchActionType.DISPATCH_TO_WEBVIEW,
            ctrl.onWarmStartSignedNotificationIntent(
                hmacKey = testHmacKey,
                action = actionOpenNotif,
                rawTarget = "/#tab=photos&sub=albums",
                explicitToken = tok,
                eventId = 901L,
                providedMacHex = mac,
                liveWebViewUrl = "$baseOrigin/",
                webViewLoading = false
            ).action
        )
        val tPark = ctrl.prepareJsDispatch("$baseOrigin/")!!
        assertEquals(
            NotificationJsCallbackAction.DEFER_UNAUTHENTICATED,
            ctrl.onJsDispatchResult(tPark, NotificationJsDispatchStatus.ACCEPTED_UNAUTHENTICATED, "$baseOrigin/").action
        )
        assertNotNull(store.record)
        assertTrue(ctrl.isPendingAwaitingAuth())
        val parkedAt = store.record!!.savedAtMs

        // Keep Activity foregrounded (NO recreation!) past 10 minutes: t = 601_000L
        nowMs = parkedAt + 601_000L
        ctrl.onMobileOAuthStarted(nowMs)

        // Expired parked target MUST be pruned from BOTH memory AND NotificationPrefs, NEVER revived!
        assertNull("Expired foreground-parked target must be pruned from memory on OAuth start", ctrl.peekPendingTarget())
        assertNull("Expired foreground-parked target must be cleared from NotificationPrefs on OAuth start", store.record)
        assertFalse("pendingAwaitingAuth must be cleared when expired target is pruned", ctrl.isPendingAwaitingAuth())

        // Complete OAuth callback and land on Hub -> MUST NOT deliver the expired target!
        ctrl.onMobileOAuthCallbackReceived(nowMs)
        ctrl.beginNavigation("$baseOrigin/api/family/mobile/exchange?code=late_ok")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertNull("Expired foreground-parked target must NEVER be delivered after OAuth completes", ctrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/"))
        assertNull(store.record)
    }

    @Test
    fun controller_recoversVerifiedHealthyCommitAfterAmbiguousPreCommitSameUrlErrorAndPreservesPendingOnRealError() {
        var docSeq = 0
        val store = InMemoryDeferredStore()
        val ctrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            docTokenGenerator = { "r5doc${++docSeq}" }
        )

        // (a) Ambiguous late same-URL error from load #1 arriving BETWEEN load #2's onPageStarted and onPageFinished:
        //     Healthy Orange Hub document probe MUST recover, stamp a fresh committedDocToken, and dispatch!
        val tokA = "p:200102:902:late-err-recover"
        val macA = signTarget("/#tab=photos&sub=timeline", 902L, tokA)
        ctrl.beginNavigation("$baseOrigin/") // Load #1 of URL X
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/#tab=photos&sub=timeline",
            explicitToken = tokA,
            eventId = 902L,
            providedMacHex = macA,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = true,
            loadingUrl = "$baseOrigin/"
        )

        val gen2 = ctrl.beginNavigation("$baseOrigin/") // Load #2 of SAME URL X
        val loadId2 = ctrl.currentMainFrameLoadId()

        // Late error callback from load #1 arrives BEFORE load #2 finishes!
        assertTrue(ctrl.onMainFrameTransportError("$baseOrigin/", "$baseOrigin/"))
        assertTrue(ctrl.isCurrentNavigationFailed())

        // Load #2 commits cleanly -> onPageFinished fires on trusted URL
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertNull("Doc token must stay null until live-DOM health probe verifies healthy commit", ctrl.currentCommittedDocToken())
        assertTrue(
            "Controller must request live-DOM health probe after ambiguous pre-commit error",
            ctrl.shouldProbeHealthyCommitAfterPreCommitError("$baseOrigin/")
        )

        // Live-DOM health probe confirms genuine Orange Hub app document -> recovers & mints fresh committedDocToken!
        val recoveredToken = ctrl.onVerifiedHealthyCommitAfterPreCommitError(
            expectedGeneration = gen2,
            expectedMainFrameLoadId = loadId2,
            liveWebViewUrl = "$baseOrigin/",
            healthy = true
        )
        assertNotNull("Healthy commit probe must recover and return fresh committedDocToken", recoveredToken)
        assertEquals(recoveredToken, ctrl.currentCommittedDocToken())
        assertFalse(ctrl.isCurrentNavigationFailed())
        assertFalse(ctrl.shouldProbeHealthyCommitAfterPreCommitError("$baseOrigin/"))

        val ticketA = ctrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/")
        assertNotNull("Recovered healthy commit must allow notification dispatch", ticketA)
        assertEquals(recoveredToken, ticketA!!.expectedDocToken)
        assertEquals(
            NotificationJsCallbackAction.COMPLETED,
            ctrl.onJsDispatchResult(ticketA, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/").action
        )
        assertNull(ctrl.peekPendingTarget())

        // (b) Genuine HTTP 502 / transport error page (probe returns healthy = false):
        //     MUST stay failed, NEVER stamp committedDocToken, and keep pendingTarget safely preserved!
        val tokB = "p:200103:903:real-err-keep"
        val macB = signTarget("/s/preserve_me_903", 903L, tokB)
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/preserve_me_903",
            explicitToken = tokB,
            eventId = 903L,
            providedMacHex = macB,
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = true,
            loadingUrl = "$baseOrigin/"
        )
        val gen3 = ctrl.beginNavigation("$baseOrigin/")
        val loadId3 = ctrl.currentMainFrameLoadId()
        assertTrue(ctrl.onMainFrameHttpError(502, "$baseOrigin/", "$baseOrigin/"))
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertTrue(ctrl.shouldProbeHealthyCommitAfterPreCommitError("$baseOrigin/"))

        // Probe sees generic Caddy/Node 502 HTML (healthy = false)
        assertNull(
            ctrl.onVerifiedHealthyCommitAfterPreCommitError(
                expectedGeneration = gen3,
                expectedMainFrameLoadId = loadId3,
                liveWebViewUrl = "$baseOrigin/",
                healthy = false
            )
        )
        assertTrue("Confirmed error document must keep generation failed", ctrl.isCurrentNavigationFailed())
        assertNull(ctrl.currentCommittedDocToken())
        assertNull("Confirmed error document must NOT dispatch", ctrl.prepareJsDispatch("$baseOrigin/", "$baseOrigin/"))
        assertEquals(
            "Confirmed error document must keep pendingTarget safely preserved without consuming it",
            "/s/preserve_me_903",
            ctrl.peekPendingTarget()?.canonicalPath
        )

        // (c) Stale probe from an older (gen, loadId) after a newer load starts MUST be ignored
        val gen4 = ctrl.beginNavigation("$baseOrigin/")
        val loadId4 = ctrl.currentMainFrameLoadId()
        assertTrue(ctrl.onMainFrameTransportError("$baseOrigin/", "$baseOrigin/"))
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        ctrl.beginNavigation("$baseOrigin/") // Load #5 starts before Load #4 probe returns!
        assertNull(
            ctrl.onVerifiedHealthyCommitAfterPreCommitError(
                expectedGeneration = gen4,
                expectedMainFrameLoadId = loadId4,
                liveWebViewUrl = "$baseOrigin/",
                healthy = true
            )
        )
    }

    @Test
    fun controller_separatesBootReadiness18sDeadlineFromRouterAck5sDeadline() {
        var monoMs = 10_000L
        val ctrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            clockMs = { 1_700_200_000_000L },
            monotonicClockMs = { monoMs }
        )

        // 1. Slow successful boot: stays AWAITING_BOOT for 8 seconds (> 5s!), settles at t = 8_000ms,
        //    invokes router (PENDING), and resolves ACCEPTED at t = 9_500ms -> SUCCEEDS cleanly!
        ctrl.beginNavigation("$baseOrigin/")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val tokSlow = "p:200104:904:slow-boot-ok"
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/#tab=photos&sub=timeline",
            explicitToken = tokSlow,
            eventId = 904L,
            providedMacHex = signTarget("/#tab=photos&sub=timeline", 904L, tokSlow),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        val ticketSlow = ctrl.prepareJsDispatch("$baseOrigin/")!!

        // Poll AWAITING_BOOT across 0ms .. 7_750ms (well past the old 5s budget!)
        for (stepMs in listOf(0L, 2_000L, 5_250L, 7_750L)) {
            monoMs = 10_000L + stepMs
            val out = ctrl.onJsDispatchResult(ticketSlow, NotificationJsDispatchStatus.AWAITING_BOOT, "$baseOrigin/")
            assertEquals("Slow boot at ${stepMs}ms must continue polling", NotificationJsCallbackAction.CONTINUE_POLLING, out.action)
            assertEquals(NotificationPollPhase.BOOT_READINESS, out.pollPhase)
            assertEquals(NotificationDeepLinkDispatcher.BOOT_POLL_INTERVAL_MS, out.pollDelayMs)
            assertTrue(ctrl.isTicketStillActive(ticketSlow))
        }

        // At t = 8_000ms, boot settles and router returns an async Promise (PENDING)
        monoMs = 10_000L + 8_000L
        val outPending1 = ctrl.onJsDispatchResult(ticketSlow, NotificationJsDispatchStatus.PENDING, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.CONTINUE_POLLING, outPending1.action)
        assertEquals(NotificationPollPhase.ROUTER_ACK, outPending1.pollPhase)
        assertEquals(NotificationDeepLinkDispatcher.ROUTER_ACK_POLL_INTERVAL_MS, outPending1.pollDelayMs)

        // At t = 9_500ms (1.5s after router invocation, well within 5s router-ack budget), router resolves ACCEPTED!
        monoMs = 10_000L + 9_500L
        val outAccepted = ctrl.onJsDispatchResult(ticketSlow, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.COMPLETED, outAccepted.action)
        assertNull(ctrl.peekPendingTarget())

        // 2. Boot exceeding 18s times out cleanly without leaking active ticket, keeping pendingTarget intact
        monoMs = 50_000L
        val tokBootTimeout = "p:200105:905:boot-timeout"
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/s/slow_boot_timeout",
            explicitToken = tokBootTimeout,
            eventId = 905L,
            providedMacHex = signTarget("/s/slow_boot_timeout", 905L, tokBootTimeout),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        val ticketBootTimeout = ctrl.prepareJsDispatch("$baseOrigin/")!!
        monoMs = 50_000L + 17_750L
        assertEquals(
            NotificationJsCallbackAction.CONTINUE_POLLING,
            ctrl.onJsDispatchResult(ticketBootTimeout, NotificationJsDispatchStatus.AWAITING_BOOT, "$baseOrigin/").action
        )
        monoMs = 50_000L + NotificationDeepLinkDispatcher.BOOT_READINESS_TIMEOUT_MS
        val bootTimedOut = ctrl.onJsDispatchResult(ticketBootTimeout, NotificationJsDispatchStatus.AWAITING_BOOT, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, bootTimedOut.action)
        assertEquals(NotificationPollPhase.BOOT_READINESS, bootTimedOut.pollPhase)
        assertFalse("Timed-out boot ticket must no longer be active", ctrl.isTicketStillActive(ticketBootTimeout))
        assertEquals("/s/slow_boot_timeout", ctrl.peekPendingTarget()?.canonicalPath)

        // 3. Router ack exceeding 5s AFTER invocation (e.g. boot took 8s, router invoked at +8s, hangs at +13s) times out cleanly
        monoMs = 100_000L
        val ticketRouterTimeout = ctrl.prepareJsDispatch("$baseOrigin/")!!
        monoMs = 100_000L + 8_000L // Boot settled after 8s, router invoked now
        assertEquals(
            NotificationJsCallbackAction.CONTINUE_POLLING,
            ctrl.onJsDispatchResult(ticketRouterTimeout, NotificationJsDispatchStatus.PENDING, "$baseOrigin/").action
        )
        monoMs = 100_000L + 8_000L + 4_900L // 4.9s after router invocation -> still within 5s budget
        assertEquals(
            NotificationJsCallbackAction.CONTINUE_POLLING,
            ctrl.onJsDispatchResult(ticketRouterTimeout, NotificationJsDispatchStatus.PENDING, "$baseOrigin/").action
        )
        monoMs = 100_000L + 8_000L + NotificationDeepLinkDispatcher.ROUTER_ACK_TIMEOUT_MS // 5.0s after router invocation -> timeout!
        val routerTimedOut = ctrl.onJsDispatchResult(ticketRouterTimeout, NotificationJsDispatchStatus.PENDING, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, routerTimedOut.action)
        assertEquals(NotificationPollPhase.ROUTER_ACK, routerTimedOut.pollPhase)
        assertFalse("Timed-out router ticket must no longer be active", ctrl.isTicketStillActive(ticketRouterTimeout))
        assertEquals("/s/slow_boot_timeout", ctrl.peekPendingTarget()?.canonicalPath)

        // 4. Independent phase-deadline & watchdog enforcement:
        //    (a) Late PENDING transition arriving AFTER the 18s boot deadline MUST time out (not start a fresh 5s ack window)
        monoMs = 200_000L
        val ticketLateBoot = ctrl.prepareJsDispatch("$baseOrigin/")!!
        monoMs = 200_000L + NotificationDeepLinkDispatcher.BOOT_READINESS_TIMEOUT_MS + 100L
        val lateTransition = ctrl.onJsDispatchResult(ticketLateBoot, NotificationJsDispatchStatus.PENDING, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, lateTransition.action)
        assertEquals(NotificationPollPhase.BOOT_READINESS, lateTransition.pollPhase)
        assertFalse(ctrl.isTicketStillActive(ticketLateBoot))

        //    (b) Late terminal ACCEPTED arriving AFTER the 5s router-ack deadline MUST be rejected
        monoMs = 300_000L
        val ticketLateAck = ctrl.prepareJsDispatch("$baseOrigin/")!!
        monoMs = 300_000L + 1_000L
        assertEquals(
            NotificationJsCallbackAction.CONTINUE_POLLING,
            ctrl.onJsDispatchResult(ticketLateAck, NotificationJsDispatchStatus.PENDING, "$baseOrigin/").action
        )
        monoMs = 300_000L + 1_000L + NotificationDeepLinkDispatcher.ROUTER_ACK_TIMEOUT_MS + 50L
        val lateAccepted = ctrl.onJsDispatchResult(ticketLateAck, NotificationJsDispatchStatus.ACCEPTED, "$baseOrigin/")
        assertEquals(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, lateAccepted.action)
        assertEquals(NotificationPollPhase.ROUTER_ACK, lateAccepted.pollPhase)
        assertEquals("/s/slow_boot_timeout", ctrl.peekPendingTarget()?.canonicalPath)

        //    (c) Missing JS callback: independent watchdog retires active ticket at deadline even if evaluateJavascript never calls back
        monoMs = 400_000L
        val ticketHungJs = ctrl.prepareJsDispatch("$baseOrigin/")!!
        assertEquals(NotificationDeepLinkDispatcher.BOOT_READINESS_TIMEOUT_MS, ctrl.currentTicketRemainingDeadlineMs(ticketHungJs))
        assertNull(ctrl.checkActiveTicketDeadline(ticketHungJs))
        monoMs = 400_000L + NotificationDeepLinkDispatcher.BOOT_READINESS_TIMEOUT_MS
        val watchdogOutcome = ctrl.onTicketWatchdogTimeout(ticketHungJs)
        assertEquals(NotificationJsCallbackAction.KEEP_PENDING_ON_ERROR, watchdogOutcome.action)
        assertEquals(NotificationPollPhase.BOOT_READINESS, watchdogOutcome.pollPhase)
        assertFalse("Watchdog must retire hung ticket", ctrl.isTicketStillActive(ticketHungJs))
        assertEquals("/s/slow_boot_timeout", ctrl.peekPendingTarget()?.canonicalPath)
    }

    @Test
    fun controller_preCommitRecoveryRejectsPreviousDocumentWithoutDisablingReplacementCommit() {
        val ctrl = NotificationDeepLinkController(baseOrigin = baseOrigin)

        // Load #1 commits with docToken1
        ctrl.beginNavigation("$baseOrigin/")
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        val docToken1 = ctrl.currentCommittedDocToken()!!

        // Queue a pending target and begin same-URL reload (Load #2)
        val tok = "p:200201:951:same-url-prev-doc"
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/#tab=photos",
            explicitToken = tok,
            eventId = 951L,
            providedMacHex = signTarget("/#tab=photos", 951L, tok),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        val gen2 = ctrl.beginNavigation("$baseOrigin/")
        val loadId2 = ctrl.currentMainFrameLoadId()
        assertEquals(docToken1, ctrl.previousCommittedDocToken())

        // Ambiguous pre-commit late error arrives for same URL
        assertTrue(ctrl.onMainFrameTransportError("$baseOrigin/", "$baseOrigin/"))
        assertTrue(ctrl.onPageFinishedObserved("$baseOrigin/", "$baseOrigin/"))
        assertTrue(ctrl.shouldProbeHealthyCommitAfterPreCommitError("$baseOrigin/"))

        // Early probe sees PREVIOUS_DOCUMENT (old window still has docToken1):
        // MUST reject WITHOUT disabling recovery for the real replacement commit!
        assertNull(
            ctrl.onVerifiedHealthyCommitAfterPreCommitError(
                expectedGeneration = gen2,
                expectedMainFrameLoadId = loadId2,
                liveWebViewUrl = "$baseOrigin/",
                probeStatus = HealthyHubDocumentProbeStatus.PREVIOUS_DOCUMENT
            )
        )
        assertTrue("Previous-document probe must keep generation failed until new document commits", ctrl.isCurrentNavigationFailed())
        assertTrue("Previous-document probe must NOT disable recovery flag", ctrl.shouldProbeHealthyCommitAfterPreCommitError("$baseOrigin/"))

        // Real replacement document finishes and probe reports HEALTHY_NEW_DOCUMENT -> recovers cleanly!
        val recoveredToken = ctrl.onVerifiedHealthyCommitAfterPreCommitError(
            expectedGeneration = gen2,
            expectedMainFrameLoadId = loadId2,
            liveWebViewUrl = "$baseOrigin/",
            probeStatus = HealthyHubDocumentProbeStatus.HEALTHY_NEW_DOCUMENT
        )
        assertNotNull(recoveredToken)
        assertNotEquals(docToken1, recoveredToken)
        assertFalse(ctrl.isCurrentNavigationFailed())
        assertNull(ctrl.previousCommittedDocToken())
    }

    @Test
    fun controller_newSamePathTapDuringOAuthGetsFreshTimestampInsteadOfInheritingExpiredTap() {
        var nowMs = 1_700_300_000_000L
        var stored: DeferredOAuthDeepLinkRecord? = null
        val store = object : DeferredOAuthTargetStore {
            override fun load(): DeferredOAuthDeepLinkRecord? = stored
            override fun save(record: DeferredOAuthDeepLinkRecord): Boolean {
                stored = record
                return true
            }
            override fun clear(): Boolean {
                stored = null
                return true
            }
        }
        val ctrl = NotificationDeepLinkController(
            baseOrigin = baseOrigin,
            deferredStore = store,
            clockMs = { nowMs }
        )

        // Tap #1 for /#tab=photos arrives during OAuth at t = 0
        ctrl.onMobileOAuthStarted(nowMs)
        val tok1 = "p:200301:961:first-tap"
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/#tab=photos",
            explicitToken = tok1,
            eventId = 961L,
            providedMacHex = signTarget("/#tab=photos", 961L, tok1),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertEquals(nowMs, stored?.savedAtMs)
        assertEquals(tok1, stored?.replayToken)

        // Advance clock past Tap #1's 10-minute TTL; a genuinely NEW signed Tap #2 for the SAME path arrives!
        nowMs += NotificationDeepLinkController.DEFERRED_OAUTH_TTL_MS + 60_000L
        val tok2 = "p:200302:962:second-tap"
        ctrl.onWarmStartSignedNotificationIntent(
            hmacKey = testHmacKey,
            action = actionOpenNotif,
            rawTarget = "/#tab=photos",
            explicitToken = tok2,
            eventId = 962L,
            providedMacHex = signTarget("/#tab=photos", 962L, tok2),
            liveWebViewUrl = "$baseOrigin/",
            webViewLoading = false
        )
        assertNotNull("New signed tap for same path MUST NOT be dropped due to older tap's expiry", stored)
        assertEquals(tok2, stored?.replayToken)
        assertEquals("New signed tap MUST receive its own fresh savedAtMs", nowMs, stored?.savedAtMs)
        assertEquals("/#tab=photos", ctrl.peekPendingTarget()?.canonicalPath)
    }
}
