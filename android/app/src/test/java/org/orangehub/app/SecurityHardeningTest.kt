package org.orangehub.app

import android.content.SharedPreferences
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure-JVM unit tests covering:
 *  - B1: Frame & origin authentication (subframe rejection, origin pinning)
 *  - B2: In-flight HTTP connection cancellation on revocation during blocked dedup & slow upload
 *  - M3: Atomic account snapshot (reject incomplete binding/key changes, reject blank bindings)
 *  - M4: Canonical APK URL & redirect hop validation (same-origin off-path & cross-origin blocked before Cookie)
 */
class SecurityHardeningTest {

    private val serversToStop = mutableListOf<MiniHttpServer>()

    @After
    fun tearDown() {
        ActiveBackupRegistry.cancelAll()
        for (srv in serversToStop) {
            srv.close()
        }
        serversToStop.clear()
    }

    private class MiniHttpServer(
        private val handler: (path: String, headers: Map<String, String>, body: InputStream, socket: Socket) -> Unit
    ) {
        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val pool = Executors.newCachedThreadPool()
        private val running = AtomicBoolean(true)

        val port: Int get() = serverSocket.localPort

        init {
            pool.execute {
                while (running.get()) {
                    val sock = try {
                        serverSocket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    pool.execute {
                        try {
                            sock.use { s ->
                                val input = BufferedInputStream(s.getInputStream())
                                val headerBytes = ByteArrayOutputStream()
                                var matched = 0
                                while (true) {
                                    val b = input.read()
                                    if (b == -1) return@use
                                    headerBytes.write(b)
                                    matched = when {
                                        matched == 0 && b == '\r'.code -> 1
                                        matched == 1 && b == '\n'.code -> 2
                                        matched == 2 && b == '\r'.code -> 3
                                        matched == 3 && b == '\n'.code -> 4
                                        b == '\r'.code -> 1
                                        else -> 0
                                    }
                                    if (matched == 4) break
                                }
                                val lines = headerBytes.toString("UTF-8").split("\r\n")
                                val reqLine = lines.firstOrNull() ?: return@use
                                val parts = reqLine.split(" ")
                                val rawTarget = if (parts.size >= 2) parts[1] else "/"
                                val path = rawTarget.substringBefore('?')
                                val headers = LinkedHashMap<String, String>()
                                for (i in 1 until lines.size) {
                                    val idx = lines[i].indexOf(':')
                                    if (idx > 0) {
                                        headers[lines[i].substring(0, idx).trim().lowercase()] =
                                            lines[i].substring(idx + 1).trim()
                                    }
                                }
                                handler(path, headers, input, s)
                            }
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }

        fun close() {
            running.set(false)
            try {
                serverSocket.close()
            } catch (_: Exception) {
            }
            pool.shutdownNow()
        }
    }

    private fun writeHttpResponse(
        socket: Socket,
        status: Int,
        reason: String,
        headers: Map<String, String> = emptyMap(),
        body: ByteArray = ByteArray(0)
    ) {
        val out = socket.getOutputStream()
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        sb.append("Content-Length: ").append(body.size).append("\r\n")
        sb.append("Connection: close\r\n")
        for ((k, v) in headers) {
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(Charsets.UTF_8))
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private class InMemorySharedPreferences(
        private val diskBacking: LinkedHashMap<String, Any?> = LinkedHashMap()
    ) : SharedPreferences {
        @Volatile
        var failCommits: Boolean = false

        fun reloadFreshProcess(): InMemorySharedPreferences {
            synchronized(diskBacking) {
                return InMemorySharedPreferences(LinkedHashMap(diskBacking))
            }
        }

        @Synchronized
        override fun getAll(): MutableMap<String, *> = synchronized(diskBacking) { LinkedHashMap(diskBacking) }

        @Synchronized
        override fun getString(key: String?, defValue: String?): String? =
            synchronized(diskBacking) { (diskBacking[key] as? String) ?: defValue }

        @Suppress("UNCHECKED_CAST")
        @Synchronized
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            synchronized(diskBacking) { (diskBacking[key] as? Set<String>)?.toMutableSet() ?: defValues }

        @Synchronized
        override fun getInt(key: String?, defValue: Int): Int =
            synchronized(diskBacking) { (diskBacking[key] as? Int) ?: defValue }

        @Synchronized
        override fun getLong(key: String?, defValue: Long): Long =
            synchronized(diskBacking) { (diskBacking[key] as? Long) ?: defValue }

        @Synchronized
        override fun getFloat(key: String?, defValue: Float): Float =
            synchronized(diskBacking) { (diskBacking[key] as? Float) ?: defValue }

        @Synchronized
        override fun getBoolean(key: String?, defValue: Boolean): Boolean =
            synchronized(diskBacking) { (diskBacking[key] as? Boolean) ?: defValue }

        @Synchronized
        override fun contains(key: String?): Boolean =
            synchronized(diskBacking) { diskBacking.containsKey(key) }

        override fun edit(): SharedPreferences.Editor = EditorImpl()

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}

        private inner class EditorImpl : SharedPreferences.Editor {
            private val pending = LinkedHashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }

            override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = values?.toSet()
            }

            override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }

            override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }

            override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }

            override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }

            override fun remove(key: String?): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = null
            }

            override fun clear(): SharedPreferences.Editor = apply { clearAll = true }

            override fun commit(): Boolean {
                if (failCommits) {
                    return false
                }
                synchronized(diskBacking) {
                    if (clearAll) diskBacking.clear()
                    for ((k, v) in pending) {
                        if (v == null) diskBacking.remove(k) else diskBacking[k] = v
                    }
                }
                return true
            }

            override fun apply() {
                commit()
            }
        }
    }

    // === B1: Frame & Origin Authentication ===

    @Test
    fun b1_authorizeWebMessage_rejectsSubframeEvenOnTrustedOrigin() {
        assertTrue(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = OriginGuard.BASE_URL,
                isMainFrame = true,
                topLevelUrl = "${OriginGuard.BASE_URL}/#tab=photos"
            )
        )
        // Same-origin subframe MUST be rejected
        assertFalse(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = OriginGuard.BASE_URL,
                isMainFrame = false,
                topLevelUrl = "${OriginGuard.BASE_URL}/#tab=photos"
            )
        )
        // Cross-origin frame MUST be rejected
        assertFalse(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = "https://evil.example.com",
                isMainFrame = true,
                topLevelUrl = "${OriginGuard.BASE_URL}/"
            )
        )
        // Scheme downgrade, port spoofing, userinfo spoofing, or untrusted top-level URL MUST be rejected
        assertFalse(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = "http://${OriginGuard.BASE_HOST}",
                isMainFrame = true,
                topLevelUrl = "${OriginGuard.BASE_URL}/"
            )
        )
        assertFalse(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = "https://${OriginGuard.BASE_HOST}:8443",
                isMainFrame = true,
                topLevelUrl = "${OriginGuard.BASE_URL}/"
            )
        )
        assertFalse(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = "https://user@${OriginGuard.BASE_HOST}",
                isMainFrame = true,
                topLevelUrl = "${OriginGuard.BASE_URL}/"
            )
        )
        assertFalse(
            OriginGuard.authorizeWebMessage(
                sourceOrigin = OriginGuard.BASE_URL,
                isMainFrame = true,
                topLevelUrl = "https://evil.example.com/"
            )
        )
    }

    // === M3: Atomic Account Snapshot & Binding Integrity ===

    @Test
    fun m3_incompleteAccountChangeRejectedAndBlankBindingNeverBypassesValidation() {
        val prefs = InMemorySharedPreferences()

        val r1 = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-alice-1",
            immichEmail = "Alice@Example.com",
            enabled = true,
            wifiOnly = true,
            chargingOnly = false,
            selectedBuckets = listOf("Camera")
        )
        assertTrue(r1.accepted)
        assertTrue(r1.generation >= 1L)
        val snap1 = PhotoBackupPrefs.getAccountSnapshot(prefs)
        assertTrue(snap1.isComplete)
        assertEquals("alice@example.com", snap1.binding)
        assertEquals("key-alice-1", snap1.apiKey)
        assertTrue(snap1.enabled)

        // Attempt to change ONLY email without a new apiKey -> MUST be rejected
        val rPartialEmail = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = null,
            immichEmail = "bob@example.com",
            enabled = null,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertFalse(rPartialEmail.accepted)
        val snapAfterPartialEmail = PhotoBackupPrefs.getAccountSnapshot(prefs)
        assertEquals("alice@example.com", snapAfterPartialEmail.binding)
        assertEquals("key-alice-1", snapAfterPartialEmail.apiKey)

        // Attempt to change ONLY apiKey without email -> MUST be rejected
        val rPartialKey = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-bob-2",
            immichEmail = "",
            enabled = null,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertFalse(rPartialKey.accepted)
        val snapAfterPartialKey = PhotoBackupPrefs.getAccountSnapshot(prefs)
        assertEquals("alice@example.com", snapAfterPartialKey.binding)
        assertEquals("key-alice-1", snapAfterPartialKey.apiKey)

        // Blank expectedBinding MUST NEVER bypass binding validation (nor generation <= 0)
        assertFalse(PhotoBackupPrefs.isGenerationActive(prefs, snap1.generation, "", requireEnabled = false))
        assertFalse(PhotoBackupPrefs.isGenerationActive(prefs, snap1.generation, "   ", requireEnabled = false))
        assertFalse(PhotoBackupPrefs.isGenerationActive(prefs, 0L, "alice@example.com", requireEnabled = false))
        assertFalse(PhotoBackupPrefs.isGenerationActive(prefs, -1L, "alice@example.com", requireEnabled = false))
        assertTrue(PhotoBackupPrefs.isGenerationActive(prefs, snap1.generation, "alice@example.com", requireEnabled = true))

        // Stale/blank updateProgress MUST NOT mutate preferences
        assertFalse(
            PhotoBackupPrefs.updateProgress(
                p = prefs,
                isRunning = true,
                lastStatus = "stale",
                expectedGeneration = snap1.generation,
                expectedBinding = ""
            )
        )
        assertFalse(
            PhotoBackupPrefs.updateProgress(
                p = prefs,
                isRunning = true,
                lastStatus = "stale",
                expectedGeneration = -1L,
                expectedBinding = "alice@example.com"
            )
        )

        // Full account switch atomically updates binding + key, increments generation, and disables auto-backup
        val rSwitch = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-bob-2",
            immichEmail = "bob@example.com",
            enabled = null,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertTrue(rSwitch.accepted)
        assertTrue(rSwitch.shouldCancelRunningWork)
        assertTrue(rSwitch.generation > snap1.generation)
        val snap2 = PhotoBackupPrefs.getAccountSnapshot(prefs)
        assertEquals("bob@example.com", snap2.binding)
        assertEquals("key-bob-2", snap2.apiKey)
        assertFalse(snap2.enabled)
        assertFalse(PhotoBackupPrefs.isGenerationActive(prefs, snap1.generation, "alice@example.com", requireEnabled = false))

        // After revocation, enabling without credentials MUST be rejected
        PhotoBackupPrefs.clearCredentialsAndDisable(prefs)
        val rEnableWithoutCreds = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = null,
            immichEmail = null,
            enabled = true,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertFalse(rEnableWithoutCreds.accepted)
        assertFalse(PhotoBackupPrefs.getAccountSnapshot(prefs).enabled)
    }

    // === B2: In-Flight Cancellation During Blocked Dedup Request & Slow Streaming Upload ===

    @Test
    fun b2_revocationCancelsBlockedDedupRequestAndBlocksStaleProgress() {
        val prefs = InMemorySharedPreferences()
        val saved = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-alice",
            immichEmail = "alice@example.com",
            enabled = true,
            wifiOnly = false,
            chargingOnly = false,
            selectedBuckets = listOf("Camera")
        )
        val requestArrived = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)

        val server = MiniHttpServer { _, headers, body, socket ->
            val len = headers["content-length"]?.toIntOrNull() ?: 0
            if (len > 0) {
                val buf = ByteArray(len)
                var off = 0
                while (off < len) {
                    val r = body.read(buf, off, len - off)
                    if (r <= 0) break
                    off += r
                }
            }
            requestArrived.countDown()
            releaseServer.await(10, TimeUnit.SECONDS)
            try {
                writeHttpResponse(socket, 200, "OK", mapOf("Content-Type" to "application/json"), """{"results":[]}""".toByteArray())
            } catch (_: Exception) {
            }
        }
        serversToStop.add(server)

        val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
        val aborted = AtomicBoolean(false)
        val unexpectedError = AtomicBoolean(false)
        val workerDone = CountDownLatch(1)

        val workerThread = Thread {
            try {
                BackupHttpExecutor.executeJsonPost(
                    targetUrl = URL("http://127.0.0.1:${server.port}/api/assets/bulk-upload-check"),
                    apiKey = "key-alice",
                    payloadBytes = """{"assets":[{"id":"img_1","checksum":"abc"}]}""".toByteArray(),
                    handle = handle,
                    isStillActive = {
                        PhotoBackupPrefs.isGenerationActive(prefs, saved.generation, "alice@example.com", requireEnabled = true)
                    }
                )
            } catch (_: BackupGenerationAbortedException) {
                aborted.set(true)
            } catch (_: Exception) {
                unexpectedError.set(true)
            } finally {
                ActiveBackupRegistry.unregister(handle)
                workerDone.countDown()
            }
        }
        workerThread.start()

        assertTrue("Dedup request should reach server", requestArrived.await(5, TimeUnit.SECONDS))

        // Trigger revocation while the dedup request is blocked waiting for server response!
        val revokedRes = PhotoBackupPrefs.clearCredentialsAndDisable(prefs)
        assertTrue(revokedRes.persisted)
        assertTrue(revokedRes.generation > saved.generation)

        // Worker MUST abort promptly (well before server's 10s hold!)
        assertTrue("Blocked dedup request must abort promptly on revocation", workerDone.await(3, TimeUnit.SECONDS))
        releaseServer.countDown()
        assertTrue("Expected BackupGenerationAbortedException", aborted.get())
        assertFalse("Unexpected non-abort exception", unexpectedError.get())

        // Stale progress update from old generation MUST be rejected
        assertFalse(
            PhotoBackupPrefs.updateProgress(
                p = prefs,
                isRunning = false,
                lastStatus = "stale completion",
                expectedGeneration = saved.generation,
                expectedBinding = "alice@example.com"
            )
        )
    }

    @Test
    fun b2_revocationCancelsSlowStreamingUploadMidTransfer() {
        val prefs = InMemorySharedPreferences()
        val saved = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-alice",
            immichEmail = "alice@example.com",
            enabled = true,
            wifiOnly = false,
            chargingOnly = false,
            selectedBuckets = listOf("Camera")
        )

        val serverSawFullUpload = AtomicBoolean(false)
        val firstChunkArrived = CountDownLatch(1)
        val totalMediaSize = 512 * 1024 // 512 KB

        val server = MiniHttpServer { _, _, body, socket ->
            try {
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    val r = body.read(buf)
                    if (r <= 0) break
                    total += r
                    if (total >= 16384) firstChunkArrived.countDown()
                    if (total >= totalMediaSize) {
                        serverSawFullUpload.set(true)
                        break
                    }
                }
                writeHttpResponse(socket, 201, "Created", mapOf("Content-Type" to "application/json"), """{"status":"created"}""".toByteArray())
            } catch (_: Exception) {
            }
        }
        serversToStop.add(server)

        val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
        val aborted = AtomicBoolean(false)
        val workerDone = CountDownLatch(1)

        val slowStream = object : InputStream() {
            private var remaining = totalMediaSize
            override fun read(): Int = if (remaining-- > 0) 0x41 else -1
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (remaining <= 0) return -1
                Thread.sleep(60)
                val n = minOf(len, remaining, 16384)
                for (i in 0 until n) b[off + i] = 0x41
                remaining -= n
                return n
            }
        }

        val workerThread = Thread {
            try {
                BackupHttpExecutor.executeStreamingMultipartUpload(
                    targetUrl = URL("http://127.0.0.1:${server.port}/api/assets"),
                    apiKey = "key-alice",
                    boundary = "----TestBoundary",
                    headBytes = "--TestBoundary\r\n\r\n".toByteArray(),
                    mediaStreamProvider = { slowStream },
                    tailBytes = "\r\n--TestBoundary--\r\n".toByteArray(),
                    handle = handle,
                    isStillActive = {
                        PhotoBackupPrefs.isGenerationActive(prefs, saved.generation, "alice@example.com", requireEnabled = true)
                    }
                )
            } catch (_: BackupGenerationAbortedException) {
                aborted.set(true)
            } finally {
                ActiveBackupRegistry.unregister(handle)
                workerDone.countDown()
            }
        }
        workerThread.start()

        assertTrue("First chunk should reach server", firstChunkArrived.await(5, TimeUnit.SECONDS))

        // Disable backup mid-upload!
        val disableRes = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = null,
            immichEmail = null,
            enabled = false,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertTrue(disableRes.shouldCancelRunningWork)
        assertTrue(workerDone.await(3, TimeUnit.SECONDS))
        assertTrue("Slow streaming upload must abort with BackupGenerationAbortedException", aborted.get())
        assertFalse("Server must NOT receive the full file after mid-stream revocation", serverSawFullUpload.get())
    }

    // === M4: APK Redirect Path & Origin Allowlist ===

    @Test
    fun m4_validatorRejectsOffPathAndCrossOriginTargets() {
        assertNotNull(
            ApkUpdateUrlValidator.validateInitialRelativePath("/api/shares/family-hub-android/files/file-apk-1?download=true")
        )
        assertNull(ApkUpdateUrlValidator.validateInitialRelativePath("/api/family/photos/config"))
        assertNull(ApkUpdateUrlValidator.validateInitialRelativePath("/api/shares/family-hub-android"))
        assertNull(ApkUpdateUrlValidator.validateInitialRelativePath("/api/shares/family-hub-android/files/a/extra"))
        assertNull(ApkUpdateUrlValidator.validateInitialRelativePath("/api/shares/family-hub-android/files/..%2fadmin"))
        assertNull(ApkUpdateUrlValidator.validateInitialRelativePath("/api/shares/family-hub-android/files/a%2fb"))

        val baseUrl = URL("${OriginGuard.BASE_URL}/api/shares/family-hub-android/files/file-1?download=true")
        assertNull(ApkUpdateUrlValidator.resolveAndValidateRedirect(baseUrl, "/api/family/photos/config"))
        assertNull(ApkUpdateUrlValidator.resolveAndValidateRedirect(baseUrl, "/api/auth/signOut"))
        assertNull(ApkUpdateUrlValidator.resolveAndValidateRedirect(baseUrl, "/admin"))
        assertNull(ApkUpdateUrlValidator.resolveAndValidateRedirect(baseUrl, "https://evil.example.com/api/shares/family-hub-android/files/file-2"))
        assertNull(ApkUpdateUrlValidator.resolveAndValidateRedirect(baseUrl, "http://${OriginGuard.BASE_HOST}/api/shares/family-hub-android/files/file-2"))
        assertNotNull(ApkUpdateUrlValidator.resolveAndValidateRedirect(baseUrl, "/api/shares/family-hub-android/files/file-2?download=true"))
    }

    @Test
    fun m4_downloaderBlocksSameOriginOffPathAndCrossOriginRedirectsBeforeSendingCookie() {
        val offPathHits = AtomicInteger(0)
        val crossOriginHits = AtomicInteger(0)
        val apkBytes = "PK\u0003\u0004valid-apk-payload-bytes".toByteArray()
        val expectedSha = MessageDigest.getInstance("SHA-256").digest(apkBytes).joinToString("") { "%02x".format(it) }

        val evilServer = MiniHttpServer { _, _, _, socket ->
            crossOriginHits.incrementAndGet()
            writeHttpResponse(socket, 200, "OK")
        }
        serversToStop.add(evilServer)

        val mainServer = MiniHttpServer { path, _, _, socket ->
            when (path) {
                "/api/shares/family-hub-android/files/redir-offpath" ->
                    writeHttpResponse(socket, 302, "Found", mapOf("Location" to "/api/family/photos/config"))
                "/api/shares/family-hub-android/files/redir-cross" ->
                    writeHttpResponse(socket, 302, "Found", mapOf("Location" to "http://127.0.0.1:${evilServer.port}/api/shares/family-hub-android/files/evil"))
                "/api/shares/family-hub-android/files/redir-good" ->
                    writeHttpResponse(socket, 302, "Found", mapOf("Location" to "/api/shares/family-hub-android/files/real-apk?download=true"))
                "/api/shares/family-hub-android/files/real-apk" ->
                    writeHttpResponse(socket, 200, "OK", mapOf("Content-Type" to "application/vnd.android.package-archive"), apkBytes)
                "/api/family/photos/config" -> {
                    offPathHits.incrementAndGet()
                    writeHttpResponse(socket, 200, "OK")
                }
                else -> writeHttpResponse(socket, 404, "Not Found")
            }
        }
        serversToStop.add(mainServer)

        val port = mainServer.port
        val tmpFile = File.createTempFile("apk-test-", ".apk")
        tmpFile.deleteOnExit()

        try {
            ApkDownloadClient.downloadWithStrictHopValidation(
                initialUrl = URL("http://127.0.0.1:$port/api/shares/family-hub-android/files/redir-offpath"),
                outFile = tmpFile,
                cookie = "access_token=secret-cookie",
                userAgent = "FamilyHubTest/1.0",
                expectedHost = "127.0.0.1",
                requireHttps = false,
                allowedPort = port
            )
            fail("Expected SecurityException for same-origin off-path redirect")
        } catch (_: SecurityException) {
            // expected
        }
        assertEquals("Off-path endpoint must NEVER receive authenticated request", 0, offPathHits.get())

        try {
            ApkDownloadClient.downloadWithStrictHopValidation(
                initialUrl = URL("http://127.0.0.1:$port/api/shares/family-hub-android/files/redir-cross"),
                outFile = tmpFile,
                cookie = "access_token=secret-cookie",
                userAgent = "FamilyHubTest/1.0",
                expectedHost = "127.0.0.1",
                requireHttps = false,
                allowedPort = port
            )
            fail("Expected SecurityException for cross-origin redirect")
        } catch (_: SecurityException) {
            // expected
        }
        assertEquals("Cross-origin server must NEVER receive authenticated request", 0, crossOriginHits.get())

        val gotSha = ApkDownloadClient.downloadWithStrictHopValidation(
            initialUrl = URL("http://127.0.0.1:$port/api/shares/family-hub-android/files/redir-good"),
            outFile = tmpFile,
            cookie = "access_token=secret-cookie",
            userAgent = "FamilyHubTest/1.0",
            expectedHost = "127.0.0.1",
            requireHttps = false,
            allowedPort = port
        )
        assertEquals(expectedSha, gotSha)
    }

    // === R2-B3: Fail closed when secure channel (WEB_MESSAGE_LISTENER) is unavailable ===

    @Test
    fun r2b3_savedCredentialsWithoutSecureChannelFailClosedAndDisconnectActiveWork() {
        val prefs = InMemorySharedPreferences()
        val saved = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-saved-alice",
            immichEmail = "alice@example.com",
            enabled = true,
            wifiOnly = true,
            chargingOnly = false,
            selectedBuckets = listOf("Camera")
        )
        PhotoBackupPrefs.recordScheduledPeriodicState(prefs, saved.generation, "alice@example.com", wifiOnly = true, chargingOnly = false)
        val activeHandle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")

        // Device lacks WEB_MESSAGE_LISTENER -> periodic sync decision MUST fail closed
        val plan = PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = false)
        assertEquals(PhotoBackupPrefs.PeriodicSyncAction.FAIL_CLOSED_CANCEL, plan.action)

        // Executing fail-closed revocation invalidates generation, clears credentials, and cancels active handles
        val revRes = PhotoBackupPrefs.clearCredentialsAndDisable(prefs)
        assertTrue(revRes.persisted)
        assertTrue(revRes.generation > saved.generation)
        assertTrue("Active backup transfer handle must be cancelled immediately", activeHandle.isCancelled)

        val snapAfter = PhotoBackupPrefs.getAccountSnapshot(prefs)
        assertFalse(snapAfter.isComplete)
        assertFalse(snapAfter.enabled)
        assertEquals("", snapAfter.apiKey)
        assertEquals("", snapAfter.binding)
        assertFalse(PhotoBackupPrefs.isGenerationActive(prefs, saved.generation, "alice@example.com", requireEnabled = false))

        // Workers cannot restart with previous credentials even if secure channel later reports true
        val laterPlan = PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true)
        assertEquals(PhotoBackupPrefs.PeriodicSyncAction.CANCEL, laterPlan.action)
    }

    // === R2-M2: Routine refreshes preserve healthy periodic work ===

    @Test
    fun r2m2_routineRefreshPreservesActivePeriodicWorkAndOnlyReplacesLegacyOrRevoked() {
        val prefs = InMemorySharedPreferences()
        val saved = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-alice",
            immichEmail = "alice@example.com",
            enabled = true,
            wifiOnly = true,
            chargingOnly = false,
            selectedBuckets = listOf("Camera")
        )

        // First sync on legacy/unrecorded schedule -> REPLACE_LEGACY once
        val pLegacy = PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true)
        assertEquals(PhotoBackupPrefs.PeriodicSyncAction.REPLACE_LEGACY, pLegacy.action)
        PhotoBackupPrefs.recordScheduledPeriodicState(prefs, saved.generation, "alice@example.com", wifiOnly = true, chargingOnly = false)

        // Simulate an actively running periodic worker for this generation
        val runningHandle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")

        // Routine web bootstrap / page reload re-submitting same credentials -> generation unchanged, KEEP_EXISTING, handle stays alive!
        val refreshSave = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-alice",
            immichEmail = "alice@example.com",
            enabled = null,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertTrue(refreshSave.accepted)
        assertFalse("Routine same-account refresh must NOT request work cancellation", refreshSave.shouldCancelRunningWork)
        assertEquals(saved.generation, refreshSave.generation)
        assertFalse("Active periodic worker handle must NOT be cancelled on routine refresh", runningHandle.isCancelled)

        val pRefresh = PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true)
        assertEquals(PhotoBackupPrefs.PeriodicSyncAction.KEEP_EXISTING, pRefresh.action)

        // Updating constraints on the same account -> UPDATE_CONSTRAINTS (in-place update, active handle stays alive!)
        val constraintSave = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = null,
            immichEmail = null,
            enabled = null,
            wifiOnly = false,
            chargingOnly = true,
            selectedBuckets = null
        )
        assertFalse(constraintSave.shouldCancelRunningWork)
        val pConstraints = PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true)
        assertEquals(PhotoBackupPrefs.PeriodicSyncAction.UPDATE_CONSTRAINTS, pConstraints.action)
        assertFalse("Constraint update on same generation must NOT cancel active handle", runningHandle.isCancelled)
        PhotoBackupPrefs.recordScheduledPeriodicState(prefs, saved.generation, "alice@example.com", wifiOnly = false, chargingOnly = true)

        // Actual account switch / revocation -> cancels old handle & bumps generation
        val switchSave = PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = "key-bob",
            immichEmail = "bob@example.com",
            enabled = null,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertTrue(switchSave.shouldCancelRunningWork)
        assertTrue("Account switch MUST cancel previous generation handle", runningHandle.isCancelled)
        assertEquals(PhotoBackupPrefs.PeriodicSyncAction.CANCEL, PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true).action)

        // Re-enabling under Bob -> REPLACE_GENERATION (since scheduled metadata was for Alice's generation)
        PhotoBackupPrefs.saveConfig(
            p = prefs,
            apiKey = null,
            immichEmail = null,
            enabled = true,
            wifiOnly = null,
            chargingOnly = null,
            selectedBuckets = null
        )
        assertEquals(
            PhotoBackupPrefs.PeriodicSyncAction.REPLACE_GENERATION,
            PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true).action
        )
    }

    // === R2-B4: Immutable per-attempt verified APK files & overlapping update protection ===

    @Test
    fun r2b4_verifiedApkIsUniqueImmutableAndProtectedAcrossOverlappingAttemptsAndPermissionHandoff() {
        val updateDir = File(System.getProperty("java.io.tmpdir"), "fh-apk-coord-${System.nanoTime()}")
        updateDir.mkdirs()
        try {
            val coord = ApkUpdateCoordinator(updateDir)

            val bytes1 = "PK\u0003\u0004verified-apk-v2.1.1-attempt-1".toByteArray()
            val sha1 = MessageDigest.getInstance("SHA-256").digest(bytes1).joinToString("") { "%02x".format(it) }

            val attempt1 = coord.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha1)
            assertNotNull(attempt1)
            attempt1!!

            // Overlapping attempt while attempt 1 is downloading MUST be rejected
            assertNull("Overlapping download attempt must be rejected while in-flight", coord.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha1))

            attempt1.tempFile.writeBytes(bytes1)
            val artifact1 = coord.promoteVerified(attempt1, sha1)
            assertTrue(artifact1.file.exists())
            assertFalse("Temp staging file should be atomically moved to verified path", attempt1.tempFile.exists())
            assertTrue(coord.verifyArtifactIntegrity(artifact1))

            // Overlapping attempt while awaiting UI handoff MUST be rejected
            assertNull("Overlapping attempt must be rejected while awaiting installer handoff", coord.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha1))

            // Enter unknown-sources permission wait -> still rejects overlapping attempts & retains artifact1
            coord.markPendingPermission(artifact1)
            assertEquals(artifact1, coord.getPendingPermissionArtifact())
            assertNull("Overlapping attempt must be rejected while unknown-sources permission is pending", coord.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha1))

            // Permission granted -> verify & hand off to installer
            assertTrue("Integrity check must pass before FileProvider handoff", coord.verifyAndMarkHandedOff(artifact1))
            assertNull(coord.getPendingPermissionArtifact())

            // Now a LATER attempt starts while system PackageInstaller may still be reading artifact1 via FileProvider!
            val bytes2 = "PK\u0003\u0004verified-apk-v2.1.2-attempt-2-different-bytes".toByteArray()
            val sha2 = MessageDigest.getInstance("SHA-256").digest(bytes2).joinToString("") { "%02x".format(it) }
            val attempt2 = coord.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha2)
            assertNotNull("New attempt after handoff should be allowed with its own unique file", attempt2)
            attempt2!!
            assertFalse("Each attempt must use a distinct verified file path", attempt2.verifiedFile.absolutePath == artifact1.file.absolutePath)

            // Even if attempt2 fails and aborts, artifact1 MUST remain untouched on disk!
            attempt2.tempFile.writeBytes("corrupted-partial-bytes".toByteArray())
            coord.abortAttempt(attempt2)
            assertFalse(attempt2.tempFile.exists())
            assertTrue("Prior handed-off artifact1 must still exist after failed attempt2", artifact1.file.exists())
            assertEquals("Prior handed-off artifact1 bytes must remain identical", sha1, ApkUpdateCoordinator.sha256File(artifact1.file))

            // Attempt 3 succeeds with the same logical filename -> writes to a NEW unique file and leaves artifact1 intact!
            val attempt3 = coord.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha2)!!
            attempt3.tempFile.writeBytes(bytes2)
            val artifact3 = coord.promoteVerified(attempt3, sha2)
            assertTrue(coord.verifyAndMarkHandedOff(artifact3))

            assertTrue(artifact1.file.exists())
            assertTrue(artifact3.file.exists())
            assertFalse(artifact1.file.canonicalPath == artifact3.file.canonicalPath)
            assertEquals(sha1, ApkUpdateCoordinator.sha256File(artifact1.file))
            assertEquals(sha2, ApkUpdateCoordinator.sha256File(artifact3.file))
        } finally {
            updateDir.listFiles()?.forEach {
                try {
                    it.setWritable(true)
                    it.delete()
                } catch (_: Exception) {
                }
            }
            updateDir.delete()
        }
    }

    // === R3-B3: Failed SharedPreferences.Editor.commit() propagation & fail-closed in-memory guard ===

    @Test
    fun r3b3_failedCommitPropagatesFailureKeepsBackupBlockedAndDoesNotAcknowledgeRevocation() {
        val authDir = File(System.getProperty("java.io.tmpdir"), "fh-r3b3-auth-${System.nanoTime()}")
        authDir.mkdirs()
        try {
            val authStore = FileBackupAuthorizationStore(authDir)
            val prefs = InMemorySharedPreferences()
            val initial = PhotoBackupPrefs.saveConfig(
                p = prefs,
                apiKey = "key-alice-durable",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = authStore
            )
            assertTrue(initial.accepted)
            assertTrue(initial.persisted)
            val activeHandle = ActiveBackupRegistry.register(initial.generation, "alice@example.com")

            // Simulate disk failure on Editor.commit() during sign-out revocation
            prefs.failCommits = true
            val failedRevoke = PhotoBackupPrefs.saveConfig(
                p = prefs,
                apiKey = PhotoBackupPrefs.REVOKED_SENTINEL,
                immichEmail = PhotoBackupPrefs.REVOKED_SENTINEL,
                enabled = false,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                clearCredentials = true,
                authStore = authStore
            )
            assertFalse("Failed commit MUST NOT be reported as persisted", failedRevoke.persisted)
            assertFalse("Failed commit MUST NOT be acknowledged as accepted", failedRevoke.accepted)
            assertTrue("Failed commit MUST still request cancellation of running work", failedRevoke.shouldCancelRunningWork)
            assertTrue("Active transfer handle must still be cancelled immediately", activeHandle.isCancelled)

            // While in this process, backup MUST stay blocked fail-closed and never schedule replacement work!
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefs, authStore))
            val blockedSnap = PhotoBackupPrefs.getAccountSnapshot(prefs, authStore)
            assertFalse(blockedSnap.enabled)
            assertFalse(blockedSnap.isComplete)
            assertFalse(
                PhotoBackupPrefs.isGenerationActive(
                    prefs, initial.generation, "alice@example.com", requireEnabled = false, authStore = authStore
                )
            )
            assertEquals(
                PhotoBackupPrefs.PeriodicSyncAction.FAIL_CLOSED_CANCEL,
                PhotoBackupPrefs.decidePeriodicSync(prefs, secureChannelSupported = true, authStore = authStore).action
            )

            // Simulate a fresh process reloading disk state + independent durable auth store:
            // Raw SharedPreferences XML still has stale credentials because commit() failed,
            // YET durable lease unlink + revocation floor STILL keeps backup fail-closed across process death!
            val reloadedProcessPrefs = prefs.reloadFreshProcess()
            assertEquals("key-alice-durable", reloadedProcessPrefs.getString("api_key", ""))
            assertTrue(reloadedProcessPrefs.getBoolean("enabled", false))
            val reloadedAuthStore = FileBackupAuthorizationStore(authDir)
            assertTrue(
                "Independent durable auth store MUST keep backup fail-closed across process restart",
                PhotoBackupPrefs.isFailClosedBlocked(reloadedProcessPrefs, reloadedAuthStore)
            )
            val diskSnap = PhotoBackupPrefs.getAccountSnapshot(reloadedProcessPrefs, reloadedAuthStore)
            assertFalse("Reloaded process MUST NOT run backup with revoked lease", diskSnap.enabled)
            assertFalse(diskSnap.isComplete)
            assertEquals("", diskSnap.apiKey)
            assertEquals(
                PhotoBackupPrefs.PeriodicSyncAction.FAIL_CLOSED_CANCEL,
                PhotoBackupPrefs.decidePeriodicSync(
                    reloadedProcessPrefs, secureChannelSupported = true, authStore = reloadedAuthStore
                ).action
            )

            // Account switch with failing commit MUST also propagate persisted=false & stay fail-closed
            val prefsSwitch = InMemorySharedPreferences()
            val switchAuth = InMemoryBackupAuthorizationStore()
            assertTrue(
                PhotoBackupPrefs.saveConfig(
                    p = prefsSwitch,
                    apiKey = "key-alice-durable",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = switchAuth
                ).persisted
            )
            prefsSwitch.failCommits = true
            val failedSwitch = PhotoBackupPrefs.saveConfig(
                p = prefsSwitch,
                apiKey = "key-bob",
                immichEmail = "bob@example.com",
                enabled = null,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                authStore = switchAuth
            )
            assertFalse(failedSwitch.persisted)
            assertFalse(failedSwitch.accepted)
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefsSwitch, switchAuth))
            assertEquals(
                PhotoBackupPrefs.PeriodicSyncAction.FAIL_CLOSED_CANCEL,
                PhotoBackupPrefs.decidePeriodicSync(prefsSwitch, secureChannelSupported = true, authStore = switchAuth).action
            )

            // Disable with failing commit MUST also propagate persisted=false & stay fail-closed across reload
            val prefsDisable = InMemorySharedPreferences()
            val disableAuth = InMemoryBackupAuthorizationStore()
            assertTrue(
                PhotoBackupPrefs.saveConfig(
                    p = prefsDisable,
                    apiKey = "key-alice-durable",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = disableAuth
                ).persisted
            )
            prefsDisable.failCommits = true
            val failedDisable = PhotoBackupPrefs.saveConfig(
                p = prefsDisable,
                apiKey = null,
                immichEmail = null,
                enabled = false,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                authStore = disableAuth
            )
            assertFalse(failedDisable.persisted)
            assertFalse(failedDisable.accepted)
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefsDisable, disableAuth))
            assertFalse(PhotoBackupPrefs.getAccountSnapshot(prefsDisable.reloadFreshProcess(), disableAuth).enabled)

            // Settings-only config write with failing commit MUST also return persisted=false
            val prefsSettings = InMemorySharedPreferences()
            val settingsAuth = InMemoryBackupAuthorizationStore()
            assertTrue(
                PhotoBackupPrefs.saveConfig(
                    p = prefsSettings,
                    apiKey = "key-alice-durable",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = settingsAuth
                ).persisted
            )
            prefsSettings.failCommits = true
            val failedSettings = PhotoBackupPrefs.saveConfig(
                p = prefsSettings,
                apiKey = null,
                immichEmail = null,
                enabled = null,
                wifiOnly = false,
                chargingOnly = true,
                selectedBuckets = null,
                authStore = settingsAuth
            )
            assertFalse(failedSettings.persisted)
            assertFalse(failedSettings.accepted)

            // Once disk recovers, retrying revocation durably clears disk state and lifts the fail-closed block
            prefs.failCommits = false
            val retryRevoke = PhotoBackupPrefs.clearCredentialsAndDisable(prefs, authStore)
            assertTrue(retryRevoke.persisted)
            assertFalse(PhotoBackupPrefs.isFailClosedBlocked(prefs, authStore))
            val cleanReload = prefs.reloadFreshProcess()
            val cleanSnap = PhotoBackupPrefs.getAccountSnapshot(cleanReload, FileBackupAuthorizationStore(authDir))
            assertFalse(cleanSnap.enabled)
            assertFalse(cleanSnap.isComplete)
            assertEquals("", cleanSnap.apiKey)
        } finally {
            authDir.listFiles()?.forEach { it.delete() }
            authDir.delete()
        }
    }

    // === R3-M3: Persist & restore pending unknown-sources APK install across Activity recreation ===

    @Test
    fun r3m3_pendingInstallSurvivesActivityRecreationAndRejectsExpiredTamperedOrEscapedArtifacts() {
        val updateDir = File(System.getProperty("java.io.tmpdir"), "fh-r3m3-coord-${System.nanoTime()}")
        val outsideDir = File(System.getProperty("java.io.tmpdir"), "fh-r3m3-outside-${System.nanoTime()}")
        updateDir.mkdirs()
        outsideDir.mkdirs()
        try {
            var fakeNowMs = 1_700_000_000_000L
            val clock = { fakeNowMs }
            val storePrefs = InMemorySharedPreferences()
            val store = SharedPrefsPendingInstallStore(storePrefs)

            val apkBytes = "PK\u0003\u0004verified-apk-r3m3-recreate-payload".toByteArray()
            val sha = MessageDigest.getInstance("SHA-256").digest(apkBytes).joinToString("") { "%02x".format(it) }

            val coord1 = ApkUpdateCoordinator(
                updateDir = updateDir,
                expectedPackageName = BuildConfig.APPLICATION_ID,
                pendingStore = store,
                clockMs = clock
            )
            val attempt = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
            attempt.tempFile.writeBytes(apkBytes)
            val artifact = coord1.promoteVerified(attempt, sha)
            coord1.markPendingPermission(artifact)

            val savedBundleRecord = coord1.exportPendingPermissionRecord()
            assertNotNull("onSaveInstanceState record must be exported while permission is pending", savedBundleRecord)
            assertNotNull("SharedPreferences backup store must persist pending record", store.load())

            // 1. Simulate Activity recreation / process kill -> brand new coordinator restores from SharedPreferences!
            fakeNowMs += 30_000L // 30 seconds later (within 10-min TTL)
            val recreatedPrefs = storePrefs.reloadFreshProcess()
            val coordRecreated = ApkUpdateCoordinator(
                updateDir = updateDir,
                expectedPackageName = BuildConfig.APPLICATION_ID,
                pendingStore = SharedPrefsPendingInstallStore(recreatedPrefs),
                clockMs = clock
            )
            val restored = coordRecreated.restorePendingPermission()
            assertNotNull("Fresh coordinator MUST restore valid pending install record after process kill", restored)
            assertEquals(artifact.file.canonicalPath, restored!!.file.canonicalPath)
            assertEquals(sha, restored.expectedSha256)
            assertTrue("Restored artifact must pass integrity re-verification & handoff", coordRecreated.verifyAndMarkHandedOff(restored))
            assertNull(
                "Persistent store must be cleared after successful handoff",
                recreatedPrefs.reloadFreshProcess().getString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH, null)
            )

            // 2. Simulate restore via savedInstanceState Bundle record when expired past TTL -> MUST reject!
            val coordExpired = ApkUpdateCoordinator(
                updateDir = updateDir,
                expectedPackageName = BuildConfig.APPLICATION_ID,
                pendingStore = store,
                clockMs = { fakeNowMs + ApkUpdateCoordinator.PENDING_INSTALL_TTL_MS + 60_000L }
            )
            assertNull(
                "Expired pending install record MUST be rejected on recreation",
                coordExpired.restorePendingPermission(savedBundleRecord)
            )

            // 3. Wrong packageName -> MUST reject!
            val wrongPkgRecord = savedBundleRecord!!.copy(packageName = "com.evil.otherapp")
            val coordWrongPkg = ApkUpdateCoordinator(
                updateDir = updateDir,
                expectedPackageName = BuildConfig.APPLICATION_ID,
                pendingStore = store,
                clockMs = clock
            )
            assertNull(
                "Pending install record with mismatched packageName MUST be rejected",
                coordWrongPkg.restorePendingPermission(wrongPkgRecord)
            )

            // 4. Path outside private updateDir -> MUST reject!
            val outsideApk = File(outsideDir, "verified-escaped.apk")
            outsideApk.writeBytes(apkBytes)
            val escapedRecord = savedBundleRecord.copy(filePath = outsideApk.canonicalPath)
            assertNull(
                "Pending install record pointing outside private updateDir MUST be rejected",
                coordWrongPkg.restorePendingPermission(escapedRecord)
            )

            // 5. Tampered APK bytes on disk -> MUST reject!
            artifact.file.setWritable(true)
            artifact.file.writeBytes("PK\u0003\u0004tampered-apk-r3m3-recreate-payload".toByteArray())
            assertNull(
                "Tampered APK bytes on disk MUST fail SHA-256 re-verification on restore",
                coordWrongPkg.restorePendingPermission(savedBundleRecord)
            )
        } finally {
            for (d in listOf(updateDir, outsideDir)) {
                d.listFiles()?.forEach {
                    try {
                        it.setWritable(true)
                        it.delete()
                    } catch (_: Exception) {
                    }
                }
                d.delete()
            }
        }
    }

    @Test
    fun r3b3_failedUnlinkFailedFloorAndFailedDirSyncPropagateErrorsAndFailClosedAcrossRestart() {
        class FaultyAuthFileOps : AuthFileOps {
            var failDeleteAuth = false
            var failOverwriteAuth = false
            var failFloorWrite = false
            var failDirSync = false
            var dirSyncCalls = 0

            override fun writeFileAndSync(target: File, content: ByteArray): Boolean {
                if (failFloorWrite && target.name.startsWith("backup_revocation_floor")) return false
                return DefaultAuthFileOps.writeFileAndSync(target, content)
            }

            override fun atomicMove(src: File, dst: File): Boolean {
                if (failFloorWrite && dst.name.startsWith("backup_revocation_floor")) return false
                return DefaultAuthFileOps.atomicMove(src, dst)
            }

            override fun deleteFile(target: File): Boolean {
                if (failDeleteAuth && target.name == "backup_auth_switch.json") return false
                return DefaultAuthFileOps.deleteFile(target)
            }

            override fun overwriteInPlaceAndSync(target: File, content: ByteArray): Boolean {
                if (failOverwriteAuth && target.name == "backup_auth_switch.json") return false
                return DefaultAuthFileOps.overwriteInPlaceAndSync(target, content)
            }

            override fun syncDirectory(dir: File): Boolean {
                dirSyncCalls++
                if (failDirSync) return false
                return DefaultAuthFileOps.syncDirectory(dir)
            }
        }

        // Case A: Failed directory sync on unlink + failed prefs commit -> error MUST propagate (persisted=false),
        //         and even if unsynced unlink is lost on reboot, synced floor still blocks fresh process!
        val dirA = File(System.getProperty("java.io.tmpdir"), "fh-r3b3-caseA-${System.nanoTime()}")
        dirA.mkdirs()
        try {
            val nowMs = 1_700_000_000_000L
            val opsA = FaultyAuthFileOps()
            val storeA = FileBackupAuthorizationStore(dirA, fileOps = opsA, clockMs = { nowMs })
            val prefsA = InMemorySharedPreferences()

            val initA = PhotoBackupPrefs.saveConfig(
                p = prefsA,
                apiKey = "key-alice-a",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = storeA
            )
            assertTrue(initA.persisted)
            assertTrue("grantAuthorization must sync parent directory", opsA.dirSyncCalls >= 1)

            // Snapshot auth switch bytes BEFORE revoke to simulate a reboot losing an unsynced unlink
            val authFileA = File(dirA, "backup_auth_switch.json")
            val preRevokeAuthBytes = authFileA.readBytes()

            // Fail directory sync on unlink only (floor write still succeeds with dir sync on second call)
            var syncFailsRemaining = 1
            val partialDirSyncOps = object : AuthFileOps by DefaultAuthFileOps {
                override fun syncDirectory(dir: File): Boolean {
                    if (syncFailsRemaining > 0) {
                        syncFailsRemaining--
                        return false
                    }
                    return DefaultAuthFileOps.syncDirectory(dir)
                }
            }
            val storeARevoke = FileBackupAuthorizationStore(dirA, fileOps = partialDirSyncOps, clockMs = { nowMs })
            prefsA.failCommits = true
            val revA = PhotoBackupPrefs.saveConfig(
                p = prefsA,
                apiKey = PhotoBackupPrefs.REVOKED_SENTINEL,
                immichEmail = PhotoBackupPrefs.REVOKED_SENTINEL,
                enabled = false,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                clearCredentials = true,
                authStore = storeARevoke
            )
            assertFalse("Unsynced auth switch unlink MUST NOT be reported as durable", revA.persisted)
            assertFalse(revA.accepted)

            // Simulate reboot resurrecting the unsynced unlinked auth switch file
            authFileA.writeBytes(preRevokeAuthBytes)
            val freshStoreA = FileBackupAuthorizationStore(dirA, clockMs = { nowMs })
            val freshPrefsA = prefsA.reloadFreshProcess()
            assertTrue(
                "Synced revocation floor MUST still fail-close backup even if unsynced unlink was lost on reboot",
                PhotoBackupPrefs.isFailClosedBlocked(freshPrefsA, freshStoreA)
            )
            assertFalse(PhotoBackupPrefs.getAccountSnapshot(freshPrefsA, freshStoreA).isComplete)
        } finally {
            dirA.listFiles()?.forEach { it.delete() }
            dirA.delete()
        }

        // Case B: Failed unlink + failed floor persistence + failed prefs commit (in-place overwrite succeeds)
        val dirB = File(System.getProperty("java.io.tmpdir"), "fh-r3b3-caseB-${System.nanoTime()}")
        dirB.mkdirs()
        try {
            val opsB = FaultyAuthFileOps()
            val storeB = FileBackupAuthorizationStore(dirB, fileOps = opsB)
            val prefsB = InMemorySharedPreferences()
            val initB = PhotoBackupPrefs.saveConfig(
                p = prefsB,
                apiKey = "key-alice-b",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = storeB
            )
            assertTrue(initB.persisted)

            prefsB.failCommits = true
            opsB.failDeleteAuth = true
            opsB.failFloorWrite = true
            val revB = PhotoBackupPrefs.saveConfig(
                p = prefsB,
                apiKey = PhotoBackupPrefs.REVOKED_SENTINEL,
                immichEmail = PhotoBackupPrefs.REVOKED_SENTINEL,
                enabled = false,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                clearCredentials = true,
                authStore = storeB
            )
            assertFalse("Failed unlink + failed floor persistence MUST propagate persisted=false", revB.persisted)
            assertFalse(revB.accepted)
            assertTrue(revB.shouldCancelRunningWork)
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefsB, storeB))

            // Even though unlink AND floor write failed, in-place synced overwrite invalidated auth switch across restart!
            val freshPrefsB = prefsB.reloadFreshProcess()
            val freshStoreB = FileBackupAuthorizationStore(dirB)
            assertNull("In-place revoked marker must invalidate auth switch on restart", freshStoreB.readAuthorization())
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(freshPrefsB, freshStoreB))
            assertFalse(PhotoBackupPrefs.getAccountSnapshot(freshPrefsB, freshStoreB).isComplete)
        } finally {
            dirB.listFiles()?.forEach { it.delete() }
            dirB.delete()
        }

        // Case C: Total storage failure (failed prefs commit + failed unlink + failed overwrite + failed floor)
        //         MUST propagate errors on revoke/disable/switch and remain fail-closed in-process!
        val dirC = File(System.getProperty("java.io.tmpdir"), "fh-r3b3-caseC-${System.nanoTime()}")
        dirC.mkdirs()
        try {
            val nowMs = 1_700_000_000_000L
            val opsC = FaultyAuthFileOps()
            val storeC = FileBackupAuthorizationStore(
                authDir = dirC,
                fileOps = opsC,
                clockMs = { nowMs }
            )
            val prefsC = InMemorySharedPreferences()
            val initC = PhotoBackupPrefs.saveConfig(
                p = prefsC,
                apiKey = "key-alice-c",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = storeC
            )
            assertTrue(initC.persisted)
            val activeHandle = ActiveBackupRegistry.register(initC.generation, "alice@example.com")

            // Inject total storage failure
            prefsC.failCommits = true
            opsC.failDeleteAuth = true
            opsC.failOverwriteAuth = true
            opsC.failFloorWrite = true

            // Disable (settings-only) MUST check and propagate revokeDurable failure
            val disableC = PhotoBackupPrefs.saveConfig(
                p = prefsC,
                apiKey = null,
                immichEmail = null,
                enabled = false,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                authStore = storeC
            )
            assertFalse("Disable with failed authStore.revokeDurable MUST propagate persisted=false", disableC.persisted)
            assertFalse(disableC.accepted)
            assertTrue(disableC.shouldCancelRunningWork)
            assertTrue(activeHandle.isCancelled)
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefsC, storeC))

            // Account switch with failed authStore.revokeDurable MUST also fail closed & propagate persisted=false
            val switchC = PhotoBackupPrefs.saveConfig(
                p = prefsC,
                apiKey = "key-bob-c",
                immichEmail = "bob@example.com",
                enabled = false,
                wifiOnly = null,
                chargingOnly = null,
                selectedBuckets = null,
                authStore = storeC
            )
            assertFalse(switchC.persisted)
            assertFalse(switchC.accepted)

            // Sign-out clearCredentials MUST also propagate persisted=false
            val clearC = PhotoBackupPrefs.clearCredentialsAndDisable(prefsC, storeC)
            assertFalse(clearC.persisted)
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefsC, storeC))
            assertEquals(
                PhotoBackupPrefs.PeriodicSyncAction.FAIL_CLOSED_CANCEL,
                PhotoBackupPrefs.decidePeriodicSync(prefsC, secureChannelSupported = true, authStore = storeC).action
            )
        } finally {
            dirC.listFiles()?.forEach { it.delete() }
            dirC.delete()
        }

        // Case D: If directory sync fails during grantAuthorization, refuse to persist a cross-restart record!
        val dirD = File(System.getProperty("java.io.tmpdir"), "fh-r3b3-caseD-${System.nanoTime()}")
        dirD.mkdirs()
        try {
            val opsD = FaultyAuthFileOps().apply { failDirSync = true }
            val storeD = FileBackupAuthorizationStore(dirD, fileOps = opsD)
            val prefsD = InMemorySharedPreferences()
            val saveD = PhotoBackupPrefs.saveConfig(
                p = prefsD,
                apiKey = "key-alice-d",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = storeD
            )
            assertFalse("Grant MUST fail when durable directory sync cannot be guaranteed", saveD.persisted)
            assertFalse(saveD.accepted)
            assertTrue(PhotoBackupPrefs.isFailClosedBlocked(prefsD, storeD))
            val freshStoreD = FileBackupAuthorizationStore(dirD)
            assertNull("No durable authorization switch may survive restart after unsynced grant", freshStoreD.readAuthorization())
            assertFalse(PhotoBackupPrefs.getAccountSnapshot(prefsD.reloadFreshProcess(), freshStoreD).isComplete)
        } finally {
            dirD.listFiles()?.forEach { it.delete() }
            dirD.delete()
        }
    }

    // === PLAN-B-ANDROID-BACKUP: Indefinite unattended background backup + authoritative server validation ===

    @Test
    fun planB_backgroundBackupAuthorizationRemainsValidPast24HoursAnd30DaysWithoutLocalTtlExpiry() {
        val authDir = File(System.getProperty("java.io.tmpdir"), "fh-planb-nottl-${System.nanoTime()}")
        authDir.mkdirs()
        try {
            val grantedAtMs = 1_700_000_000_000L
            var currentClockMs = grantedAtMs
            val store = FileBackupAuthorizationStore(authDir, clockMs = { currentClockMs })
            val prefs = InMemorySharedPreferences()

            val saved = PhotoBackupPrefs.saveConfig(
                p = prefs,
                apiKey = "key-alice-longlived",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = store
            )
            assertTrue(saved.accepted)
            assertTrue(saved.persisted)
            PhotoBackupPrefs.recordScheduledPeriodicState(
                prefs, saved.generation, "alice@example.com", wifiOnly = true, chargingOnly = false
            )

            // 1. Advance clock 25 hours (> old 24h TTL) and reload in a fresh process -> MUST remain valid!
            currentClockMs = grantedAtMs + 25L * 60L * 60L * 1000L
            val freshAfter25hPrefs = prefs.reloadFreshProcess()
            val freshAfter25hStore = FileBackupAuthorizationStore(authDir, clockMs = { currentClockMs })
            assertFalse(
                "Authorization must NOT fail-close after 25 hours",
                PhotoBackupPrefs.isFailClosedBlocked(freshAfter25hPrefs, freshAfter25hStore)
            )
            val snap25h = PhotoBackupPrefs.getAccountSnapshot(freshAfter25hPrefs, freshAfter25hStore)
            assertTrue(snap25h.isComplete)
            assertTrue(snap25h.enabled)
            assertEquals("key-alice-longlived", snap25h.apiKey)
            assertTrue(
                PhotoBackupPrefs.isGenerationActive(
                    freshAfter25hPrefs, saved.generation, "alice@example.com", requireEnabled = true, authStore = freshAfter25hStore
                )
            )
            assertEquals(
                PhotoBackupPrefs.PeriodicSyncAction.KEEP_EXISTING,
                PhotoBackupPrefs.decidePeriodicSync(freshAfter25hPrefs, secureChannelSupported = true, authStore = freshAfter25hStore).action
            )

            // 2. Advance clock 30 days (and 180 days) -> MUST still remain valid without reopening WebView!
            for (days in listOf(30L, 180L)) {
                currentClockMs = grantedAtMs + days * 24L * 60L * 60L * 1000L
                val freshPrefs = prefs.reloadFreshProcess()
                val freshStore = FileBackupAuthorizationStore(authDir, clockMs = { currentClockMs })
                val rec = freshStore.readAuthorization()
                assertNotNull("Authorization record must remain valid after $days days", rec)
                val snap = PhotoBackupPrefs.getAccountSnapshot(freshPrefs, freshStore)
                assertTrue("Snapshot must remain complete after $days days", snap.isComplete)
                assertTrue("Auto-backup must remain enabled after $days days", snap.enabled)
                assertEquals("alice@example.com", snap.binding)
            }

            // 3. Explicit revocation still immediately and durably invalidates across fresh instances!
            val rev = PhotoBackupPrefs.clearCredentialsAndDisable(prefs, store)
            assertTrue(rev.persisted)
            val afterRevPrefs = prefs.reloadFreshProcess()
            val afterRevStore = FileBackupAuthorizationStore(authDir, clockMs = { currentClockMs })
            assertNull(afterRevStore.readAuthorization())
            assertFalse(PhotoBackupPrefs.getAccountSnapshot(afterRevPrefs, afterRevStore).isComplete)
            assertFalse(PhotoBackupPrefs.getAccountSnapshot(afterRevPrefs, afterRevStore).enabled)
        } finally {
            authDir.listFiles()?.forEach { it.delete() }
            authDir.delete()
        }
    }

    @Test
    fun planB_serverSideAuthoritativeValidationProceedsRevokesOn401403OrMismatchAndRetriesOnTransientError() {
        val authDir = File(System.getProperty("java.io.tmpdir"), "fh-planb-srvauth-${System.nanoTime()}")
        authDir.mkdirs()
        try {
            val responseStatus = AtomicInteger(200)
            val responseBody = AtomicReference("""{"id":"u1","email":"Alice@Example.com"}""")
            val seenApiKeys = java.util.Collections.synchronizedList(mutableListOf<String>())

            val server = MiniHttpServer { path, headers, _, socket ->
                seenApiKeys.add(headers["x-api-key"] ?: "")
                if (path == "/api/users/me") {
                    val code = responseStatus.get()
                    writeHttpResponse(
                        socket,
                        code,
                        if (code == 200) "OK" else "ERR",
                        mapOf("Content-Type" to "application/json"),
                        responseBody.get().toByteArray(Charsets.UTF_8)
                    )
                } else {
                    writeHttpResponse(socket, 404, "Not Found")
                }
            }
            serversToStop.add(server)
            val usersMeUrl = URL("http://127.0.0.1:${server.port}/api/users/me")

            fun setupAuthorizedPrefs(subDir: String): Triple<InMemorySharedPreferences, FileBackupAuthorizationStore, PhotoBackupPrefs.SaveConfigResult> {
                val d = File(authDir, subDir).apply { mkdirs() }
                val st = FileBackupAuthorizationStore(d)
                val pr = InMemorySharedPreferences()
                val saved = PhotoBackupPrefs.saveConfig(
                    p = pr,
                    apiKey = "key-alice-valid",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = st
                )
                assertTrue(saved.persisted)
                return Triple(pr, st, saved)
            }

            // 1. HTTP 200 with matching user email -> PROCEED, credentials preserved
            run {
                val (pr, st, saved) = setupAuthorizedPrefs("case-200")
                responseStatus.set(200)
                responseBody.set("""{"id":"u1","email":"Alice@Example.com"}""")
                var cancelCalls = 0
                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                try {
                    val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                        prefs = pr,
                        authStore = st,
                        usersMeUrl = usersMeUrl,
                        apiKey = "key-alice-valid",
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        requireEnabled = true,
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ }
                    )
                    assertEquals(PhotoBackupWorker.PreflightAction.PROCEED, decision.action)
                    assertEquals(0, cancelCalls)
                    assertTrue(PhotoBackupPrefs.getAccountSnapshot(pr, st).enabled)
                    assertEquals("key-alice-valid", PhotoBackupPrefs.getAccountSnapshot(pr, st).apiKey)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }
            }

            // 2. HTTP 401 & HTTP 403 -> AUTH_REVOKED_STOP, durably disables & clears creds, cancels work, sets clear status
            for (rejectCode in listOf(401, 403)) {
                val (pr, st, saved) = setupAuthorizedPrefs("case-$rejectCode")
                responseStatus.set(rejectCode)
                responseBody.set("""{"message":"Unauthorized","statusCode":$rejectCode}""")
                var cancelCalls = 0
                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                try {
                    val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                        prefs = pr,
                        authStore = st,
                        usersMeUrl = usersMeUrl,
                        apiKey = "key-alice-valid",
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        requireEnabled = true,
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ }
                    )
                    assertEquals("HTTP $rejectCode must cleanly stop & revoke", PhotoBackupWorker.PreflightAction.AUTH_REVOKED_STOP, decision.action)
                    assertEquals("HTTP $rejectCode must cancel scheduled periodic & one-time work", 1, cancelCalls)
                    val freshPrefs = pr.reloadFreshProcess()
                    val freshStore = FileBackupAuthorizationStore(File(authDir, "case-$rejectCode"))
                    val snapAfter = PhotoBackupPrefs.getAccountSnapshot(freshPrefs, freshStore)
                    assertFalse("HTTP $rejectCode must disable backup", snapAfter.enabled)
                    assertFalse("HTTP $rejectCode must clear credentials", snapAfter.isComplete)
                    assertEquals("", snapAfter.apiKey)
                    assertNull("HTTP $rejectCode must durably revoke auth switch", freshStore.readAuthorization())
                    assertTrue(
                        "HTTP $rejectCode must surface clear auth-expired status",
                        (freshPrefs.getString("last_status", "") ?: "").contains("授权已失效")
                    )
                    assertTrue(
                        "HTTP $rejectCode must surface status code in lastError",
                        (freshPrefs.getString("last_error", "") ?: "").contains("$rejectCode")
                    )
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }
            }

            // 3. HTTP 200 with MISMATCHED user account/binding -> AUTH_REVOKED_STOP, durably disables & cancels work
            run {
                val (pr, st, saved) = setupAuthorizedPrefs("case-mismatch")
                responseStatus.set(200)
                responseBody.set("""{"id":"u2","email":"bob@example.com"}""")
                var cancelCalls = 0
                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                try {
                    val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                        prefs = pr,
                        authStore = st,
                        usersMeUrl = usersMeUrl,
                        apiKey = "key-alice-valid",
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        requireEnabled = true,
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ }
                    )
                    assertEquals(PhotoBackupWorker.PreflightAction.AUTH_REVOKED_STOP, decision.action)
                    assertEquals(1, cancelCalls)
                    val snapAfter = PhotoBackupPrefs.getAccountSnapshot(
                        pr.reloadFreshProcess(),
                        FileBackupAuthorizationStore(File(authDir, "case-mismatch"))
                    )
                    assertFalse(snapAfter.enabled)
                    assertFalse(snapAfter.isComplete)
                    assertTrue((pr.getString("last_error", "") ?: "").contains("账号不匹配"))
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }
            }

            // 4. Transient HTTP 503 error -> TRANSIENT_RETRY, preserves credentials & config, does NOT cancel work!
            run {
                val (pr, st, saved) = setupAuthorizedPrefs("case-503")
                responseStatus.set(503)
                responseBody.set("""{"message":"Service Unavailable"}""")
                var cancelCalls = 0
                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                try {
                    val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                        prefs = pr,
                        authStore = st,
                        usersMeUrl = usersMeUrl,
                        apiKey = "key-alice-valid",
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        requireEnabled = true,
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ }
                    )
                    assertEquals(PhotoBackupWorker.PreflightAction.TRANSIENT_RETRY, decision.action)
                    assertEquals("Transient 5xx must NOT cancel scheduled work", 0, cancelCalls)
                    val snapAfter = PhotoBackupPrefs.getAccountSnapshot(
                        pr.reloadFreshProcess(),
                        FileBackupAuthorizationStore(File(authDir, "case-503"))
                    )
                    assertTrue("Transient 5xx must preserve enabled state", snapAfter.enabled)
                    assertTrue("Transient 5xx must preserve credentials", snapAfter.isComplete)
                    assertEquals("key-alice-valid", snapAfter.apiKey)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }
            }

            // 5. Transient network failure (unreachable/closed port) -> TRANSIENT_RETRY, preserves credentials & config!
            run {
                val (pr, st, saved) = setupAuthorizedPrefs("case-neterr")
                val closedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
                val deadUrl = URL("http://127.0.0.1:$closedPort/api/users/me")
                var cancelCalls = 0
                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                try {
                    val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                        prefs = pr,
                        authStore = st,
                        usersMeUrl = deadUrl,
                        apiKey = "key-alice-valid",
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        requireEnabled = true,
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ }
                    )
                    assertEquals(PhotoBackupWorker.PreflightAction.TRANSIENT_RETRY, decision.action)
                    assertEquals("Network error must NOT cancel scheduled work", 0, cancelCalls)
                    val snapAfter = PhotoBackupPrefs.getAccountSnapshot(
                        pr.reloadFreshProcess(),
                        FileBackupAuthorizationStore(File(authDir, "case-neterr"))
                    )
                    assertTrue("Network error must preserve enabled state", snapAfter.enabled)
                    assertTrue("Network error must preserve credentials", snapAfter.isComplete)
                    assertEquals("key-alice-valid", snapAfter.apiKey)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }
            }
        } finally {
            authDir.walkBottomUp().forEach { it.delete() }
        }
    }

    @Test
    fun r3m3_stalePendingExpiresAndActivityRecreationVerifiesPermissionReturnAndRejectsWrongSigner() {
        val updateDir = File(System.getProperty("java.io.tmpdir"), "fh-r3m3-flow-${System.nanoTime()}")
        updateDir.mkdirs()
        try {
            var fakeNowMs = 1_700_000_000_000L
            val clock = { fakeNowMs }
            val apkBytes = "PK\u0003\u0004verified-apk-r3m3-flow-payload".toByteArray()
            val sha = MessageDigest.getInstance("SHA-256").digest(apkBytes).joinToString("") { "%02x".format(it) }

            // 1. Stale pending entry MUST expire when checking isDownloadingOrPending() or starting a new update
            run {
                val prefs = InMemorySharedPreferences()
                val store = SharedPrefsPendingInstallStore(prefs)
                val coord = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, store, clock)
                val att = coord.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord.promoteVerified(att, sha)
                coord.markPendingPermission(art)
                assertTrue(coord.isDownloadingOrPending())

                // Fresh Activity restores pending record without any settings callback
                val recreatedCoord = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(prefs.reloadFreshProcess()),
                    clock
                )
                assertNotNull(recreatedCoord.restorePendingPermission())
                assertTrue(recreatedCoord.isDownloadingOrPending())

                // Advance past 10-minute TTL -> isDownloadingOrPending() MUST expire it and allow new attempts!
                fakeNowMs += ApkUpdateCoordinator.PENDING_INSTALL_TTL_MS + 1_000L
                assertFalse("Stale pending entry MUST NOT block after TTL", recreatedCoord.isDownloadingOrPending())
                assertNull(recreatedCoord.getPendingPermissionArtifact())
                val newAtt = recreatedCoord.tryBeginAttempt("FamilyHub-v2.1.3.apk", sha)
                assertNotNull("New update attempt MUST succeed once stale pending expires", newAtt)
                recreatedCoord.abortAttempt(newAtt!!)
            }

            // 2. Fresh Activity restores valid pending entry -> first onResume() with permission=false preserves
            //    pending record (so a late callback is not wiped), while tryBeginAttempt() or a second onResume()
            //    without permission cleanly unblocks future updates!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)
                val savedRec = coord1.exportPendingPermissionRecord()

                val coordFresh = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(prefs.reloadFreshProcess()),
                    clock
                )
                var installerCalls = 0
                val controllerFresh = ApkInstallFlowController(
                    coordinator = coordFresh,
                    canRequestPackageInstalls = { false },
                    verifyApkSignature = { true },
                    launchSettings = {},
                    launchInstaller = { installerCalls++ }
                )
                assertNotNull(controllerFresh.onActivityCreate(savedRec))
                assertTrue(coordFresh.isPendingPermissionRestored())
                // First recreated onResume() MUST preserve pending record for arriving Settings callback
                val firstResumeOutcome = controllerFresh.onActivityResume()
                assertEquals(ApkInstallFlowOutcome.PENDING_AWAITING_PERMISSION, firstResumeOutcome)
                assertEquals(0, installerCalls)
                assertNotNull("Pending record must survive first recreated onResume()", coordFresh.getPendingPermissionArtifact())
                // Second onResume() still without permission or callback discards orphaned entry
                val secondResumeOutcome = controllerFresh.onActivityResume()
                assertEquals(ApkInstallFlowOutcome.DISCARDED_ORPHANED, secondResumeOutcome)
                assertEquals(0, installerCalls)
                assertFalse("Orphaned restored entry must be discarded so updates are not blocked", coordFresh.isDownloadingOrPending())
                val nextAtt = coordFresh.tryBeginAttempt("FamilyHub-v2.1.3.apk", sha)
                assertNotNull("New attempt must be allowed after orphaned entry discard", nextAtt)
                coordFresh.abortAttempt(nextAtt!!)
            }

            // 2b. R3-M3 Regression: Recreated Activity -> onCreate(savedRecord) -> first onResume() with
            //     permission=false -> onInstallPermissionResult() with permission=true -> verifies integrity
            //     & signature and launches installer ONCE!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)
                val savedRec = coord1.exportPendingPermissionRecord()

                val coord2 = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(prefs.reloadFreshProcess()),
                    clock
                )
                var permissionGranted = false
                var sigChecks = 0
                var installerCalls = 0
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { permissionGranted },
                    verifyApkSignature = {
                        sigChecks++
                        true
                    },
                    launchSettings = { fail("Settings should not relaunch") },
                    launchInstaller = { installerCalls++ }
                )
                assertNotNull(controller2.onActivityCreate(savedRec))
                // First onResume() fires BEFORE Settings permission callback while permission is still false
                assertEquals(ApkInstallFlowOutcome.PENDING_AWAITING_PERMISSION, controller2.onActivityResume())
                assertEquals(0, installerCalls)
                assertNotNull("Pending install record must NOT be wiped by first recreated onResume()", coord2.getPendingPermissionArtifact())

                // Settings permission callback arrives with permission now true
                permissionGranted = true
                assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, controller2.onInstallPermissionResult())
                assertEquals("Signature verification must run before launching installer", 1, sigChecks)
                assertEquals("Installer must be launched exactly once", 1, installerCalls)
                assertFalse(coord2.isDownloadingOrPending())
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller2.onActivityResume())
            }

            // 2c. R3-M3 Regression: Recreated Activity -> onResume() with permission=true -> launches
            //     installer ONCE, and subsequent onInstallPermissionResult() is a no-op (no double launch)!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)
                val savedRec = coord1.exportPendingPermissionRecord()

                val coord2 = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(prefs.reloadFreshProcess()),
                    clock
                )
                var sigChecks = 0
                var installerCalls = 0
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = {
                        sigChecks++
                        true
                    },
                    launchSettings = { fail("Settings should not relaunch") },
                    launchInstaller = { installerCalls++ }
                )
                assertNotNull(controller2.onActivityCreate(savedRec))
                assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, controller2.onActivityResume())
                assertEquals(1, sigChecks)
                assertEquals(1, installerCalls)
                assertFalse(coord2.isDownloadingOrPending())
                // Subsequent callback MUST be an idempotent no-op (no double launch!)
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller2.onInstallPermissionResult())
                assertEquals("Installer must NOT be launched twice", 1, installerCalls)
            }

            // 2d. R3-M3 Regression: Recreated Activity -> first onResume() with permission=false ->
            //     onInstallPermissionResult() with permission still false -> clears pending & invokes onPermissionDenied()!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)
                val savedRec = coord1.exportPendingPermissionRecord()

                val recreatedPrefs = prefs.reloadFreshProcess()
                val coord2 = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(recreatedPrefs),
                    clock
                )
                var installerCalls = 0
                var deniedCalls = 0
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { false },
                    verifyApkSignature = { true },
                    launchSettings = { fail("Settings should not relaunch") },
                    launchInstaller = { installerCalls++ },
                    onPermissionDenied = { deniedCalls++ }
                )
                assertNotNull(controller2.onActivityCreate(savedRec))
                assertEquals(ApkInstallFlowOutcome.PENDING_AWAITING_PERMISSION, controller2.onActivityResume())
                assertEquals(0, deniedCalls)
                assertEquals(ApkInstallFlowOutcome.PERMISSION_DENIED, controller2.onInstallPermissionResult())
                assertEquals(0, installerCalls)
                assertEquals("onPermissionDenied must be invoked once", 1, deniedCalls)
                assertFalse("Pending record must be cleared after explicit denial", coord2.isDownloadingOrPending())
                assertNull(recreatedPrefs.reloadFreshProcess().getString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH, null))
            }

            // 3. Activity recreation + settings permission return with VALID signer -> verifies certs & launches installer ONCE
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                var settingsLaunched = 0
                var installerLaunched1 = 0
                val controller1 = ApkInstallFlowController(
                    coordinator = coord1,
                    canRequestPackageInstalls = { false },
                    verifyApkSignature = { true },
                    launchSettings = { settingsLaunched++ },
                    launchInstaller = { installerLaunched1++ }
                )
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                assertEquals(ApkInstallFlowOutcome.SETTINGS_REQUESTED, controller1.launchOrRequestPermission(art))
                assertEquals(1, settingsLaunched)
                assertEquals(0, installerLaunched1)
                val savedBundleRecord = controller1.onActivitySaveInstanceState()
                assertNotNull(savedBundleRecord)

                // Activity recreated -> permission now granted + matching installed signing certificate
                fakeNowMs += 15_000L
                val coord2 = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(prefs.reloadFreshProcess()),
                    clock
                )
                val installedCerts = setOf("aa11bb22cc33dd44ee55ff6677889900")
                var launchedArtifact: VerifiedApkArtifact? = null
                var sigChecks = 0
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = {
                        sigChecks++
                        ApkSignatureVerifier.matchesInstalledSigner(
                            expectedPackageName = BuildConfig.APPLICATION_ID,
                            installedCertDigests = installedCerts,
                            archivePackageName = BuildConfig.APPLICATION_ID,
                            archiveCertDigests = installedCerts
                        )
                    },
                    launchSettings = { fail("Settings should not relaunch once permission is granted") },
                    launchInstaller = { launchedArtifact = it }
                )
                assertNotNull(controller2.onActivityCreate(savedBundleRecord))
                val returnOutcome = controller2.onInstallPermissionResult()
                assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, returnOutcome)
                assertEquals(1, sigChecks)
                assertNotNull(launchedArtifact)
                assertEquals(art.file.canonicalPath, launchedArtifact!!.file.canonicalPath)
                assertFalse(coord2.isDownloadingOrPending())
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller2.onActivityResume())
            }

            // 4. Activity recreation + settings permission return with WRONG signer -> REJECTS BEFORE installer launch!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)
                val savedBundleRecord = coord1.exportPendingPermissionRecord()

                val recreatedPrefs = prefs.reloadFreshProcess()
                val coord2 = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(recreatedPrefs),
                    clock
                )
                val installedCerts = setOf("aa11bb22cc33dd44ee55ff6677889900")
                val wrongSignerCerts = setOf("deadbeef000000001111111122222222")
                var installerCalls = 0
                var failureReason = ""
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = {
                        ApkSignatureVerifier.matchesInstalledSigner(
                            expectedPackageName = BuildConfig.APPLICATION_ID,
                            installedCertDigests = installedCerts,
                            archivePackageName = BuildConfig.APPLICATION_ID,
                            archiveCertDigests = wrongSignerCerts
                        )
                    },
                    launchSettings = { fail("Settings should not launch on permission return") },
                    launchInstaller = { installerCalls++ },
                    onVerificationFailed = { failureReason = it }
                )
                assertNotNull(controller2.onActivityCreate(savedBundleRecord))
                val outcome = controller2.onInstallPermissionResult()
                assertEquals(ApkInstallFlowOutcome.VERIFICATION_FAILED, outcome)
                assertEquals("Wrong signer MUST be rejected BEFORE installer launch", 0, installerCalls)
                assertTrue("Expected signature failure message", failureReason.contains("签名"))
                assertFalse("Failed verification must clear pending state so future updates are not blocked", coord2.isDownloadingOrPending())
                assertNull(recreatedPrefs.reloadFreshProcess().getString(ApkUpdateCoordinator.STATE_KEY_FILE_PATH, null))
            }
        } finally {
            updateDir.listFiles()?.forEach {
                try {
                    it.setWritable(true)
                    it.delete()
                } catch (_: Exception) {
                }
            }
            updateDir.delete()
        }
    }

    @Test
    fun r1m2_failedDurableRevocationSurfacesFailureAndGenerationScopedRetryCannotTouchNewerAccount() {
        val authRoot = File(System.getProperty("java.io.tmpdir"), "fh-r1m2-revretry-${System.nanoTime()}")
        authRoot.mkdirs()

        class ToggleFailAuthFileOps : AuthFileOps {
            @Volatile
            var failWritesAndDeletes: Boolean = false
            override fun writeFileAndSync(target: File, content: ByteArray): Boolean =
                if (failWritesAndDeletes) false else DefaultAuthFileOps.writeFileAndSync(target, content)
            override fun atomicMove(src: File, dst: File): Boolean =
                if (failWritesAndDeletes) false else DefaultAuthFileOps.atomicMove(src, dst)
            override fun deleteFile(target: File): Boolean =
                if (failWritesAndDeletes) false else DefaultAuthFileOps.deleteFile(target)
            override fun overwriteInPlaceAndSync(target: File, content: ByteArray): Boolean =
                if (failWritesAndDeletes) false else DefaultAuthFileOps.overwriteInPlaceAndSync(target, content)
            override fun syncDirectory(dir: File): Boolean =
                if (failWritesAndDeletes) false else DefaultAuthFileOps.syncDirectory(dir)
        }

        val server = MiniHttpServer { path, _, _, sock ->
            if (path == "/api/users/me") {
                writeHttpResponse(sock, 401, "Unauthorized", body = """{"message":"Invalid API key"}""".toByteArray())
            } else {
                writeHttpResponse(sock, 404, "Not Found")
            }
        }
        serversToStop.add(server)

        try {
            // 1. Preflight rejection when BOTH authStore writes AND prefs.commit() fail:
            //    Must stop transfers immediately, return AUTH_REVOCATION_FAILED (NOT AUTH_REVOKED_STOP),
            //    surface persistence failure, schedule generation-scoped revocation retry, and then
            //    durably clear on fresh-process retry once storage recovers.
            run {
                val subDir = File(authRoot, "preflight-both-fail")
                val ops = ToggleFailAuthFileOps()
                val prefs = InMemorySharedPreferences()
                val store = FileBackupAuthorizationStore(subDir, ops)
                val saved = PhotoBackupPrefs.saveConfig(
                    p = prefs,
                    apiKey = "key-alice-old",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = store
                )
                assertTrue(saved.accepted && saved.persisted)

                // Inject failure in BOTH persistence mechanisms!
                ops.failWritesAndDeletes = true
                prefs.failCommits = true

                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                var cancelCalls = 0
                var retryCalls = 0
                var retryStatus = ""
                var retryError = ""
                try {
                    val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                        prefs = prefs,
                        authStore = store,
                        usersMeUrl = URL("http://127.0.0.1:${server.port}/api/users/me"),
                        apiKey = "key-alice-old",
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        requireEnabled = true,
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ },
                        scheduleRevocationRetry = { st, err ->
                            retryCalls++
                            retryStatus = st
                            retryError = err
                        }
                    )
                    assertEquals(
                        "Failed durable revocation MUST return AUTH_REVOCATION_FAILED, NOT AUTH_REVOKED_STOP",
                        PhotoBackupWorker.PreflightAction.AUTH_REVOCATION_FAILED,
                        decision.action
                    )
                    assertFalse("revocationPersisted must be false", decision.revocationPersisted)
                    assertTrue("In-flight handle must be cancelled immediately", handle.isCancelled)
                    assertEquals("Scheduled backup transfers must be cancelled immediately", 1, cancelCalls)
                    assertEquals("Generation-scoped revocation retry must be scheduled", 1, retryCalls)
                    assertTrue("Prefs must surface fail-closed revocation persistence failure", PhotoBackupPrefs.isRevocationPersistenceFailed(prefs))
                    assertTrue(PhotoBackupPrefs.getEffectiveLastError(prefs).contains("持久化清除失败"))
                    assertFalse("In-memory snapshot must stay fail-closed", PhotoBackupPrefs.getAccountSnapshot(prefs, store).isComplete)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }

                // While storage is STILL broken in a fresh process, generation-scoped retry returns RETRY_NEEDED
                val freshPrefsStillBroken = prefs.reloadFreshProcess().apply { failCommits = true }
                val freshStoreStillBroken = FileBackupAuthorizationStore(subDir, ops)
                var retryCancelCalls = 0
                val stillFailingOutcome = PhotoBackupWorker.executeGenerationScopedRevocationRetry(
                    prefs = freshPrefsStillBroken,
                    authStore = freshStoreStillBroken,
                    expectedGen = saved.generation,
                    expectedBinding = "alice@example.com",
                    lastStatus = retryStatus,
                    lastError = retryError,
                    cancelBackupWork = { retryCancelCalls++ }
                )
                assertEquals(PhotoBackupPrefs.RevocationRetryOutcome.RETRY_NEEDED, stillFailingOutcome)
                assertEquals(1, retryCancelCalls)

                // Storage recovers -> fresh-process generation-scoped retry durably revokes BOTH stores!
                ops.failWritesAndDeletes = false
                val freshPrefsRecovered = prefs.reloadFreshProcess()
                val freshStoreRecovered = FileBackupAuthorizationStore(subDir, ops)
                val recoveredOutcome = PhotoBackupWorker.executeGenerationScopedRevocationRetry(
                    prefs = freshPrefsRecovered,
                    authStore = freshStoreRecovered,
                    expectedGen = saved.generation,
                    expectedBinding = "alice@example.com",
                    lastStatus = retryStatus,
                    lastError = retryError,
                    cancelBackupWork = { retryCancelCalls++ }
                )
                assertEquals(PhotoBackupPrefs.RevocationRetryOutcome.REVOKED_PERSISTED, recoveredOutcome)

                // Verify across a brand-new fresh process that credentials & authStore are completely gone
                val postRestartSnap = PhotoBackupPrefs.getAccountSnapshot(
                    freshPrefsRecovered.reloadFreshProcess(),
                    FileBackupAuthorizationStore(subDir)
                )
                assertFalse("Old authorization MUST be durably gone after retry", postRestartSnap.isComplete)
                assertEquals("", postRestartSnap.apiKey)
                assertNull(FileBackupAuthorizationStore(subDir).readAuthorization())
            }

            // 2. Mid-run rejection when authStore fails OR prefs.commit() fails:
            //    Must return AUTH_REVOCATION_FAILED, stop transfers, schedule retry, and recover cleanly.
            for (mode in listOf("auth_fail_only", "prefs_fail_only", "both_fail")) {
                val subDir = File(authRoot, "midrun-$mode")
                val ops = ToggleFailAuthFileOps()
                val prefs = InMemorySharedPreferences()
                val store = FileBackupAuthorizationStore(subDir, ops)
                val saved = PhotoBackupPrefs.saveConfig(
                    p = prefs,
                    apiKey = "key-midrun-$mode",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = store
                )
                assertTrue(saved.accepted && saved.persisted)

                if (mode == "auth_fail_only" || mode == "both_fail") ops.failWritesAndDeletes = true
                if (mode == "prefs_fail_only" || mode == "both_fail") prefs.failCommits = true

                val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
                var cancelCalls = 0
                var retryCalls = 0
                try {
                    val decision = PhotoBackupWorker.handleMidRunAuthRejectionWithPrefs(
                        prefs = prefs,
                        authStore = store,
                        exception = PhotoBackupWorker.ImmichAuthRejectedException(401, "云相册授权已失效（HTTP 401）"),
                        expectedGen = saved.generation,
                        expectedBinding = "alice@example.com",
                        handle = handle,
                        cancelAllScheduledWork = { cancelCalls++ },
                        scheduleRevocationRetry = { _, _ -> retryCalls++ }
                    )
                    assertEquals(
                        "Mid-run ($mode) MUST return AUTH_REVOCATION_FAILED",
                        PhotoBackupWorker.PreflightAction.AUTH_REVOCATION_FAILED,
                        decision.action
                    )
                    assertFalse(decision.revocationPersisted)
                    assertTrue(handle.isCancelled)
                    assertEquals(1, cancelCalls)
                    assertEquals(1, retryCalls)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }

                // Storage recovers -> generation-scoped retry finishes durable revocation!
                ops.failWritesAndDeletes = false
                prefs.failCommits = false
                val retryOutcome = PhotoBackupWorker.executeGenerationScopedRevocationRetry(
                    prefs = prefs.reloadFreshProcess(),
                    authStore = FileBackupAuthorizationStore(subDir, ops),
                    expectedGen = saved.generation,
                    expectedBinding = "alice@example.com",
                    lastStatus = PhotoBackupWorker.AUTH_EXPIRED_STATUS,
                    lastError = "HTTP 401",
                    cancelBackupWork = {}
                )
                assertEquals(
                    "Mid-run ($mode) retry must durably finish revocation",
                    PhotoBackupPrefs.RevocationRetryOutcome.REVOKED_PERSISTED,
                    retryOutcome
                )
                assertNull(FileBackupAuthorizationStore(subDir).readAuthorization())
            }

            // 3. Generation-scoped revocation retry MUST NOT clear or cancel a newer account's credentials!
            run {
                val subDir = File(authRoot, "newer-account-protected")
                val ops = ToggleFailAuthFileOps()
                val prefs = InMemorySharedPreferences()
                val store = FileBackupAuthorizationStore(subDir, ops)
                val aliceSaved = PhotoBackupPrefs.saveConfig(
                    p = prefs,
                    apiKey = "key-alice-v1",
                    immichEmail = "alice@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = store
                )
                assertTrue(aliceSaved.accepted && aliceSaved.persisted)

                // Alice's revocation fails persistence -> schedules retry scoped to (aliceSaved.generation, "alice@example.com")
                ops.failWritesAndDeletes = true
                prefs.failCommits = true
                val handle = ActiveBackupRegistry.register(aliceSaved.generation, "alice@example.com")
                try {
                    val dec = PhotoBackupWorker.handleMidRunAuthRejectionWithPrefs(
                        prefs = prefs,
                        authStore = store,
                        exception = PhotoBackupWorker.ImmichAuthRejectedException(401, "HTTP 401"),
                        expectedGen = aliceSaved.generation,
                        expectedBinding = "alice@example.com",
                        handle = handle,
                        cancelAllScheduledWork = {},
                        scheduleRevocationRetry = { _, _ -> }
                    )
                    assertEquals(PhotoBackupWorker.PreflightAction.AUTH_REVOCATION_FAILED, dec.action)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }

                // Storage recovers and Bob signs in as a NEWER account & enables backup!
                ops.failWritesAndDeletes = false
                prefs.failCommits = false
                val bobSaved = PhotoBackupPrefs.saveConfig(
                    p = prefs,
                    apiKey = "key-bob-v2",
                    immichEmail = "bob@example.com",
                    enabled = true,
                    wifiOnly = true,
                    chargingOnly = false,
                    selectedBuckets = listOf("Camera"),
                    authStore = store
                )
                assertTrue(bobSaved.accepted && bobSaved.persisted)
                assertTrue(bobSaved.generation > aliceSaved.generation)
                val bobEnable = PhotoBackupPrefs.saveConfig(
                    p = prefs,
                    apiKey = null,
                    immichEmail = null,
                    enabled = true,
                    wifiOnly = null,
                    chargingOnly = null,
                    selectedBuckets = null,
                    authStore = store
                )
                assertTrue(bobEnable.accepted && bobEnable.persisted)

                // Now Alice's queued generation-scoped revocation retry runs -> MUST be SUPERSEDED_NO_OP!
                var bobCancelCalls = 0
                val retryOutcome = PhotoBackupWorker.executeGenerationScopedRevocationRetry(
                    prefs = prefs,
                    authStore = store,
                    expectedGen = aliceSaved.generation,
                    expectedBinding = "alice@example.com",
                    lastStatus = PhotoBackupWorker.AUTH_EXPIRED_STATUS,
                    lastError = "HTTP 401",
                    cancelBackupWork = { bobCancelCalls++ }
                )
                assertEquals(PhotoBackupPrefs.RevocationRetryOutcome.SUPERSEDED_NO_OP, retryOutcome)
                assertEquals("Old retry MUST NOT cancel Bob's scheduled work", 0, bobCancelCalls)

                val bobSnapAfter = PhotoBackupPrefs.getAccountSnapshot(
                    prefs.reloadFreshProcess(),
                    FileBackupAuthorizationStore(subDir)
                )
                assertTrue("Bob's account must remain complete", bobSnapAfter.isComplete)
                assertTrue("Bob's periodic backup must remain enabled", bobSnapAfter.enabled)
                assertEquals("bob@example.com", bobSnapAfter.binding)
                assertEquals("key-bob-v2", bobSnapAfter.apiKey)
            }
        } finally {
            authRoot.walkBottomUp().forEach { it.delete() }
        }
    }

    @Test
    fun r1m3_validUploadKeyWithoutUserReadFailsClosedWithDistinctScopeMessage() {
        val authDir = File(System.getProperty("java.io.tmpdir"), "fh-r1m3-scope-${System.nanoTime()}")
        authDir.mkdirs()

        val uploadOnlyKey = "immich-valid-upload-key-no-user-read"
        val server = MiniHttpServer { path, headers, _, sock ->
            val key = headers["x-api-key"] ?: ""
            when {
                key == uploadOnlyKey && path == "/api/assets/bulk-upload-check" -> {
                    writeHttpResponse(
                        sock,
                        200,
                        "OK",
                        mapOf("Content-Type" to "application/json"),
                        """{"results":[]}""".toByteArray()
                    )
                }
                key == uploadOnlyKey && path == "/api/users/me" -> {
                    writeHttpResponse(
                        sock,
                        403,
                        "Forbidden",
                        mapOf("Content-Type" to "application/json"),
                        """{"message":"Forbidden: Missing required permission: user.read","error":"Forbidden","statusCode":403}""".toByteArray()
                    )
                }
                else -> writeHttpResponse(sock, 401, "Unauthorized")
            }
        }
        serversToStop.add(server)

        try {
            val prefs = InMemorySharedPreferences()
            val store = FileBackupAuthorizationStore(authDir)
            val saved = PhotoBackupPrefs.saveConfig(
                p = prefs,
                apiKey = uploadOnlyKey,
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = store
            )
            assertTrue(saved.accepted && saved.persisted)

            val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
            try {
                // Confirm the key IS a valid upload key against /api/assets/bulk-upload-check
                val uploadProbe = BackupHttpExecutor.executeJsonPost(
                    targetUrl = URL("http://127.0.0.1:${server.port}/api/assets/bulk-upload-check"),
                    apiKey = uploadOnlyKey,
                    payloadBytes = """{"assets":[]}""".toByteArray(),
                    handle = handle,
                    isStillActive = { true }
                )
                assertEquals("Key must be valid for uploads", 200, uploadProbe.statusCode)

                // Preflight against /api/users/me MUST fail closed (no uploads without verified identity)
                // AND emit the distinct user.read scope reconfiguration message rather than labeling key expired!
                var cancelCalls = 0
                val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                    prefs = prefs,
                    authStore = store,
                    usersMeUrl = URL("http://127.0.0.1:${server.port}/api/users/me"),
                    apiKey = uploadOnlyKey,
                    expectedGen = saved.generation,
                    expectedBinding = "alice@example.com",
                    requireEnabled = true,
                    handle = handle,
                    cancelAllScheduledWork = { cancelCalls++ }
                )
                assertEquals(PhotoBackupWorker.PreflightAction.AUTH_REVOKED_STOP, decision.action)
                assertEquals("missing_user_read_permission", decision.reasonCode)
                assertEquals(PhotoBackupWorker.SCOPE_RECONFIG_REQUIRED_STATUS, decision.statusMessage)
                assertTrue("Detail must mention user.read permission", decision.detail.contains("user.read"))
                assertFalse("Scope error status MUST NOT label valid key expired", decision.statusMessage.contains("已失效"))
                assertFalse("Scope error detail MUST NOT label valid key expired", decision.detail.contains("已失效"))
                assertEquals(1, cancelCalls)

                val snapAfter = PhotoBackupPrefs.getAccountSnapshot(
                    prefs.reloadFreshProcess(),
                    FileBackupAuthorizationStore(authDir)
                )
                assertFalse("Backup must stay fail-closed when identity cannot be verified", snapAfter.isComplete)
                assertEquals(PhotoBackupWorker.SCOPE_RECONFIG_REQUIRED_STATUS, prefs.getString("last_status", ""))
            } finally {
                ActiveBackupRegistry.unregister(handle)
            }
        } finally {
            authDir.walkBottomUp().forEach { it.delete() }
        }
    }

    @Test
    fun r1n2_stalledOrBroken401And403ErrorBodyStillReturnsAuthoritativeRejection() {
        val authDir = File(System.getProperty("java.io.tmpdir"), "fh-r1n2-stalled-${System.nanoTime()}")
        authDir.mkdirs()

        val server = MiniHttpServer { path, _, _, sock ->
            val out = sock.getOutputStream()
            when (path) {
                "/stalled-401" -> {
                    // Send HTTP 401 headers promising 4096 body bytes, then stall!
                    out.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n".toByteArray())
                    out.flush()
                    Thread.sleep(5000)
                }
                "/stalled-403" -> {
                    out.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n".toByteArray())
                    out.flush()
                    Thread.sleep(5000)
                }
                else -> writeHttpResponse(sock, 404, "Not Found")
            }
        }
        serversToStop.add(server)

        try {
            for ((path, expectedCode) in listOf("/stalled-401" to 401, "/stalled-403" to 403)) {
                val handle = ActiveBackupRegistry.register(1L, "alice@example.com")
                try {
                    val startMs = System.currentTimeMillis()
                    val resp = BackupHttpExecutor.executeJsonGet(
                        targetUrl = URL("http://127.0.0.1:${server.port}$path"),
                        apiKey = "key-stalled",
                        handle = handle,
                        isStillActive = { true },
                        readTimeoutMs = 15000,
                        errorBodyTimeoutMs = 250L
                    )
                    val elapsedMs = System.currentTimeMillis() - startMs
                    assertEquals("Authoritative HTTP $expectedCode must NOT be lost to stalled error body", expectedCode, resp.statusCode)
                    assertTrue("Stalled error body must unblock promptly (took ${elapsedMs}ms)", elapsedMs < 3000L)
                } finally {
                    ActiveBackupRegistry.unregister(handle)
                }
            }

            // End-to-end preflight check with stalled 401 error body -> AUTH_REVOKED_STOP (NOT TRANSIENT_RETRY!)
            val prefs = InMemorySharedPreferences()
            val store = FileBackupAuthorizationStore(authDir)
            val saved = PhotoBackupPrefs.saveConfig(
                p = prefs,
                apiKey = "key-stalled",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = store
            )
            assertTrue(saved.accepted && saved.persisted)
            val handle = ActiveBackupRegistry.register(saved.generation, "alice@example.com")
            try {
                val decision = PhotoBackupWorker.preflightValidateWithPrefs(
                    prefs = prefs,
                    authStore = store,
                    usersMeUrl = URL("http://127.0.0.1:${server.port}/stalled-401"),
                    apiKey = "key-stalled",
                    expectedGen = saved.generation,
                    expectedBinding = "alice@example.com",
                    requireEnabled = true,
                    handle = handle,
                    cancelAllScheduledWork = {}
                )
                assertEquals(
                    "Stalled 401 error body must still trigger authoritative revocation, not transient retry",
                    PhotoBackupWorker.PreflightAction.AUTH_REVOKED_STOP,
                    decision.action
                )
            } finally {
                ActiveBackupRegistry.unregister(handle)
            }
        } finally {
            authDir.walkBottomUp().forEach { it.delete() }
        }
    }

    @Test
    fun r1m4_installerHandoffDurablySingleUseRejectsFailedConsumeAndStaleSavedRecord() {
        val updateDir = File(System.getProperty("java.io.tmpdir"), "fh-r1m4-singleuse-${System.nanoTime()}")
        updateDir.mkdirs()
        try {
            var fakeNowMs = 1_700_000_000_000L
            val clock = { fakeNowMs }
            val apkBytes = "PK\u0003\u0004verified-apk-r1m4-singleuse-payload".toByteArray()
            val sha = MessageDigest.getInstance("SHA-256").digest(apkBytes).joinToString("") { "%02x".format(it) }

            // 1. Failed clear/consume commit -> MUST NOT launch installer; fresh-process restoration after
            //    storage recovery launches installer AT MOST ONCE, and subsequent fresh process cannot replay!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)

                // Inject commit failure during durable consume/clear!
                prefs.failCommits = true
                var totalInstallerLaunches = 0
                var failedReason = ""
                val controller1 = ApkInstallFlowController(
                    coordinator = coord1,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = { true },
                    launchSettings = { fail("Settings should not launch") },
                    launchInstaller = { totalInstallerLaunches++ },
                    onVerificationFailed = { failedReason = it }
                )
                val failedOutcome = controller1.onInstallPermissionResult()
                assertEquals(
                    "Failed durable consume must refuse installer launch",
                    ApkInstallFlowOutcome.HANDOFF_PERSISTENCE_FAILED,
                    failedOutcome
                )
                assertEquals("Installer MUST NOT launch when durable consume commit fails", 0, totalInstallerLaunches)
                assertTrue("Expected handoff persistence failure reason", failedReason.contains("持久化"))

                // Fresh process starts within TTL after storage recovers -> launches installer EXACTLY ONCE
                val prefsProcess2 = prefs.reloadFreshProcess()
                val coord2 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefsProcess2), clock)
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = { true },
                    launchSettings = { fail("Settings should not launch") },
                    launchInstaller = { totalInstallerLaunches++ }
                )
                assertNotNull("Unconsumed attempt may restore once storage recovers", controller2.onActivityCreate(null))
                assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, controller2.onInstallPermissionResult())
                assertEquals("Installer must launch exactly once across processes", 1, totalInstallerLaunches)

                // Third fresh process within TTL MUST NOT restore or relaunch the consumed attempt!
                val prefsProcess3 = prefsProcess2.reloadFreshProcess()
                val coord3 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefsProcess3), clock)
                val controller3 = ApkInstallFlowController(
                    coordinator = coord3,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = { true },
                    launchSettings = { fail("Settings should not launch") },
                    launchInstaller = { totalInstallerLaunches++ }
                )
                assertNull("Consumed attempt must NOT restore from disk", controller3.onActivityCreate(null))
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller3.onActivityResume())
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller3.onInstallPermissionResult())
                assertEquals("Total launches must remain strictly 1", 1, totalInstallerLaunches)
            }

            // 2. Restoration from a STALE saved Activity record (savedInstanceState Bundle) after successful
            //    handoff MUST be rejected by durable consumed marker (zero replay)!
            run {
                val prefs = InMemorySharedPreferences()
                val coord1 = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord1.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord1.promoteVerified(att, sha)
                coord1.markPendingPermission(art)

                var installerLaunches = 0
                val controller1 = ApkInstallFlowController(
                    coordinator = coord1,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = { true },
                    launchSettings = { fail("Settings should not launch") },
                    launchInstaller = { installerLaunches++ }
                )
                // Capture Activity savedInstanceState record BEFORE handoff
                val staleSavedRecord = controller1.onActivitySaveInstanceState()
                assertNotNull(staleSavedRecord)

                // Successful handoff consumes attemptId durably and launches installer ONCE
                assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, controller1.onInstallPermissionResult())
                assertEquals(1, installerLaunches)

                // Fresh process Activity recreated with the STALE savedInstanceState Bundle record
                val coord2 = ApkUpdateCoordinator(
                    updateDir,
                    BuildConfig.APPLICATION_ID,
                    SharedPrefsPendingInstallStore(prefs.reloadFreshProcess()),
                    clock
                )
                val controller2 = ApkInstallFlowController(
                    coordinator = coord2,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = { true },
                    launchSettings = { fail("Settings should not launch") },
                    launchInstaller = { installerLaunches++ }
                )
                assertNull(
                    "Stale saved Activity record for already-consumed attempt MUST be rejected",
                    controller2.onActivityCreate(staleSavedRecord)
                )
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller2.onActivityResume())
                assertEquals(ApkInstallFlowOutcome.NO_PENDING, controller2.onInstallPermissionResult())
                assertEquals("Installer MUST NOT replay from stale saved Activity record", 1, installerLaunches)
            }

            // 3. Direct handoff (permission already granted) also requires durable consume before launch
            run {
                val prefs = InMemorySharedPreferences()
                val coord = ApkUpdateCoordinator(updateDir, BuildConfig.APPLICATION_ID, SharedPrefsPendingInstallStore(prefs), clock)
                val att = coord.tryBeginAttempt("FamilyHub-v2.1.1.apk", sha)!!
                att.tempFile.writeBytes(apkBytes)
                val art = coord.promoteVerified(att, sha)

                var launches = 0
                val controller = ApkInstallFlowController(
                    coordinator = coord,
                    canRequestPackageInstalls = { true },
                    verifyApkSignature = { true },
                    launchSettings = {},
                    launchInstaller = { launches++ }
                )
                prefs.failCommits = true
                assertEquals(ApkInstallFlowOutcome.HANDOFF_PERSISTENCE_FAILED, controller.launchOrRequestPermission(art))
                assertEquals(0, launches)

                prefs.failCommits = false
                assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, controller.launchOrRequestPermission(art))
                assertEquals(1, launches)

                // Re-invoking with the same artifact must be rejected as already consumed
                assertFalse("Same artifact must not be handed off twice", coord.verifyAndMarkHandedOff(art))
            }
        } finally {
            updateDir.listFiles()?.forEach {
                try {
                    it.setWritable(true)
                    it.delete()
                } catch (_: Exception) {
                }
            }
            updateDir.delete()
        }
    }

    // === Codex B1: Hosted Artifact Isolation from Privileged WebView ===

    @Test
    fun b1_hostedArtifactsAndUntrustedPathsAreRejectedByWebMessageAndWebViewNavigation() {
        val allowedUiUrls = listOf(
            OriginGuard.BASE_URL,
            "${OriginGuard.BASE_URL}/",
            "${OriginGuard.BASE_URL}/?tab=mine",
            "${OriginGuard.BASE_URL}/#tab=photos",
            "${OriginGuard.BASE_URL}/family",
            "${OriginGuard.BASE_URL}/family/hub",
            "${OriginGuard.BASE_URL}/store",
            "${OriginGuard.BASE_URL}/store/items",
            "${OriginGuard.BASE_URL}/s/sample-pack",
            "${OriginGuard.BASE_URL}/share/preview_pack-1"
        )
        for (url in allowedUiUrls) {
            assertTrue("Expected trusted UI URL: $url", OriginGuard.isTrustedFamilyHubUiUrl(url))
            assertTrue("Expected allowed WebView navigation URL: $url", OriginGuard.isAllowedWebViewNavigationUrl(url))
            assertTrue(
                "Expected main-frame WebMessage allowed on trusted UI URL: $url",
                OriginGuard.authorizeWebMessage(OriginGuard.BASE_URL, true, url)
            )
        }

        // OAuth exchange handoff may navigate inside WebView (to set session cookie & 302 to /),
        // but MUST NOT be authorized to call privileged JS bridge methods directly.
        val exchangeUrl = "${OriginGuard.BASE_URL}/api/family/mobile/exchange?code=abc123"
        assertTrue(OriginGuard.isAllowedWebViewNavigationUrl(exchangeUrl))
        assertFalse(OriginGuard.isTrustedFamilyHubUiUrl(exchangeUrl))
        assertFalse(OriginGuard.authorizeWebMessage(OriginGuard.BASE_URL, true, exchangeUrl))

        val blockedUrls = listOf(
            "${OriginGuard.BASE_URL}/a",
            "${OriginGuard.BASE_URL}/a/",
            "${OriginGuard.BASE_URL}/a/sanya-guide/",
            "${OriginGuard.BASE_URL}/a/evil/index.html",
            "${OriginGuard.BASE_URL}/A/evil/",
            "${OriginGuard.BASE_URL}//a/evil/",
            "${OriginGuard.BASE_URL}/a%2Fevil/",
            "${OriginGuard.BASE_URL}/family/../a/evil/",
            "${OriginGuard.BASE_URL}/family/%2e%2e/a/evil/",
            "${OriginGuard.BASE_URL}/api/artifact-host/deploy",
            "${OriginGuard.BASE_URL}/share/abc123/edit",
            "${OriginGuard.BASE_URL}/s/abc/extra",
            "${OriginGuard.BASE_URL}/api/shares/abc/files/1"
        )
        for (url in blockedUrls) {
            assertFalse("Hosted artifact / non-UI URL must NOT be trusted UI: $url", OriginGuard.isTrustedFamilyHubUiUrl(url))
            assertFalse("Hosted artifact / non-UI URL must NOT load inside privileged WebView: $url", OriginGuard.isAllowedWebViewNavigationUrl(url))
            assertFalse(
                "Main-frame WebMessage on hosted artifact / non-UI URL MUST be rejected: $url",
                OriginGuard.authorizeWebMessage(OriginGuard.BASE_URL, true, url)
            )
        }

        // Opaque sandboxed origin ("null") must ALWAYS be rejected
        assertFalse(OriginGuard.authorizeWebMessage("null", true, "${OriginGuard.BASE_URL}/"))
        assertFalse(OriginGuard.authorizeWebMessage("null", true, "${OriginGuard.BASE_URL}/a/sanya-guide/"))
    }

    // === Codex M3: Durable Notification Credential Revocation on Sign-Out ===

    @Test
    fun m3_notificationPrefsClearCredentialsWipesStateAndPropagatesCommitFailure() {
        val prefs = InMemorySharedPreferences()

        val saved = NotificationPrefs.saveConfig(
            sp = prefs,
            serverUrl = OriginGuard.BASE_URL,
            deviceId = "and-owner-123456",
            deviceToken = "secret-token-abcdef",
            enabled = true,
            instantMode = true
        )
        assertTrue(saved)
        assertTrue(NotificationPrefs.isRegistered(prefs))
        val activeStatus = NotificationPrefs.toStatusJson(prefs, hasPermission = true)
        assertEquals(true, activeStatus.getBoolean("enabled"))
        assertEquals(true, activeStatus.getBoolean("registered"))
        assertEquals("and-owner-123456", activeStatus.getString("deviceId"))

        // Simulate disk commit failure during clearCredentials -> must return false so caller does not report revoked
        prefs.failCommits = true
        val failedClear = NotificationPrefs.saveConfig(
            sp = prefs,
            serverUrl = OriginGuard.BASE_URL,
            enabled = false,
            clearCredentials = true
        )
        assertFalse("Commit failure during clearCredentials must propagate false", failedClear)

        // Restore working commit -> clearCredentials must wipe deviceId, token, enabled, lastEventId, serviceRunning
        prefs.failCommits = false
        val cleared = NotificationPrefs.saveConfig(
            sp = prefs,
            serverUrl = OriginGuard.BASE_URL,
            enabled = false,
            clearCredentials = true
        )
        assertTrue(cleared)
        assertFalse(NotificationPrefs.isRegistered(prefs))
        val clearedStatus = NotificationPrefs.toStatusJson(prefs, hasPermission = true)
        assertEquals(false, clearedStatus.getBoolean("enabled"))
        assertEquals(false, clearedStatus.getBoolean("registered"))
        assertEquals("", clearedStatus.getString("deviceId"))
        assertEquals(0L, clearedStatus.getLong("lastEventId"))
        assertEquals(false, clearedStatus.getBoolean("serviceRunning"))
    }

    // === P0-12: Batch-ID-scoped Android Shared File Queue ===

    @Test
    fun p0_12_pendingShareBatchQueueIsolatesConcurrentBatchesAndVerifiesExactReads() {
        val tmpDir = File.createTempFile("share_batch_test", "").apply {
            delete()
            mkdirs()
        }
        try {
            val f1 = File(tmpDir, "first.bin").apply { writeBytes("hello-batch-1".toByteArray()) }
            val f2 = File(tmpDir, "second.bin").apply { writeBytes("world-batch-2-newer".toByteArray()) }
            val queue = PendingShareBatchQueue()

            val b1 = queue.enqueue(
                listOf(SharedFileItem(f1, "first.txt", "text/plain", f1.length())),
                batchId = "batch-1"
            )
            // Concurrent second share arrives while first batch is still being read
            val b2 = queue.enqueue(
                listOf(SharedFileItem(f2, "second.txt", "text/plain", f2.length())),
                batchId = "batch-2"
            )
            assertEquals("batch-1", b1.batchId)
            assertEquals("batch-2", b2.batchId)
            assertEquals("batch-1", queue.peek()?.batchId)

            // Read batch-1 in chunks by exact batchId
            val chunk1 = queue.readChunk("batch-1", 0, 0L, 5)
            val chunk2 = queue.readChunk("batch-1", 0, 5L, 64)
            assertNotNull(chunk1)
            assertNotNull(chunk2)
            assertEquals("hello-batch-1", String(chunk1!! + chunk2!!))

            // Out-of-bounds or wrong batchId returns null without losing queued batches
            assertNull(queue.readChunk("nonexistent-batch", 0, 0L, 16))
            assertNull(queue.readChunk("batch-1", 0, 999L, 16))
            assertTrue(queue.isNotEmpty())

            // Clearing batch-1 by batchId removes ONLY batch-1 and leaves batch-2 intact
            val removed1 = queue.removeBatch("batch-1")
            assertEquals(1, removed1.size)
            assertEquals("first.txt", removed1[0].name)
            assertTrue(queue.isNotEmpty())
            assertEquals("batch-2", queue.peek()?.batchId)

            val b2Full = queue.readChunk("batch-2", 0, 0L, 64)
            assertNotNull(b2Full)
            assertEquals("world-batch-2-newer", String(b2Full!!))

            val removed2 = queue.removeBatch("batch-2")
            assertEquals(1, removed2.size)
            assertFalse(queue.isNotEmpty())
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun p0_12_removeBatchStrictRefusesBlankOrUnknownBatchIdAndReturnsAccurateReceipt() {
        val tmpDir = File.createTempFile("share_batch_strict_test", "").apply {
            delete()
            mkdirs()
        }
        try {
            val f1 = File(tmpDir, "a.bin").apply { writeBytes("alpha".toByteArray()) }
            val f2 = File(tmpDir, "b.bin").apply { writeBytes("beta".toByteArray()) }
            val queue = PendingShareBatchQueue()

            queue.enqueue(listOf(SharedFileItem(f1, "a.txt", "text/plain", f1.length())), batchId = "b-strict-1")
            queue.enqueue(listOf(SharedFileItem(f2, "b.txt", "text/plain", f2.length())), batchId = "b-strict-2")
            assertEquals(2, queue.size())

            // Blank or null batchId MUST NEVER wipe or pop any batch!
            val blankRes = queue.removeBatchStrict("")
            assertFalse(blankRes.cleared)
            assertEquals(0, blankRes.removedItems.size)
            assertEquals(2, blankRes.remainingBatches)
            assertEquals(2, queue.size())

            val nullRes = queue.removeBatchStrict(null)
            assertFalse(nullRes.cleared)
            assertEquals(0, nullRes.removedItems.size)
            assertEquals(2, nullRes.remainingBatches)

            // Unknown batchId MUST NOT remove anything
            val unknownRes = queue.removeBatchStrict("non-existent-batch")
            assertFalse(unknownRes.cleared)
            assertEquals("non-existent-batch", unknownRes.batchId)
            assertEquals(0, unknownRes.removedItems.size)
            assertEquals(2, unknownRes.remainingBatches)

            // Exact batchId removes ONLY that batch and reports remainingBatches=1
            val exact1 = queue.removeBatchStrict("b-strict-1")
            assertTrue(exact1.cleared)
            assertEquals("b-strict-1", exact1.batchId)
            assertEquals(1, exact1.removedItems.size)
            assertEquals("a.txt", exact1.removedItems[0].name)
            assertEquals(1, exact1.remainingBatches)
            assertEquals("b-strict-2", queue.peek()?.batchId)

            // Retry of recently cleared batchId replays idempotent success receipt (without re-removing items or touching b-strict-2)
            val dupRes = queue.removeBatchStrict("b-strict-1")
            assertTrue(dupRes.cleared)
            assertTrue(dupRes.replayed)
            assertEquals("b-strict-1", dupRes.batchId)
            assertEquals(1, dupRes.removedCount)
            assertEquals(0, dupRes.removedItems.size)
            assertEquals(1, dupRes.remainingBatches)
            assertEquals("b-strict-2", queue.peek()?.batchId)

            val exact2 = queue.removeBatchStrict("b-strict-2")
            assertTrue(exact2.cleared)
            assertFalse(exact2.replayed)
            assertEquals(1, exact2.removedCount)
            assertEquals(1, exact2.removedItems.size)
            assertEquals(0, exact2.remainingBatches)
            assertFalse(queue.isNotEmpty())
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun p0_12_removeBatchStrictBoundedReceiptCacheReplaysAndEvictsOldest() {
        val tmpDir = File.createTempFile("share_batch_replay_cache", "").apply {
            delete()
            mkdirs()
        }
        try {
            val f1 = File(tmpDir, "1.bin").apply { writeBytes("one".toByteArray()) }
            val f2 = File(tmpDir, "2.bin").apply { writeBytes("two".toByteArray()) }
            val f3 = File(tmpDir, "3.bin").apply { writeBytes("three".toByteArray()) }
            val f4 = File(tmpDir, "4.bin").apply { writeBytes("four".toByteArray()) }
            val queue = PendingShareBatchQueue(maxReceiptCacheSize = 2)

            queue.enqueue(
                listOf(
                    SharedFileItem(f1, "1.txt", "text/plain", f1.length()),
                    SharedFileItem(f2, "2.txt", "text/plain", f2.length())
                ),
                batchId = "batch-r1"
            )
            queue.enqueue(listOf(SharedFileItem(f3, "3.txt", "text/plain", f3.length())), batchId = "batch-r2")
            queue.enqueue(listOf(SharedFileItem(f4, "4.txt", "text/plain", f4.length())), batchId = "batch-r3")

            val firstClear = queue.removeBatchStrict("batch-r1")
            assertTrue(firstClear.cleared)
            assertFalse(firstClear.replayed)
            assertEquals(2, firstClear.removedCount)
            assertEquals(2, firstClear.removedItems.size)
            assertEquals(2, firstClear.remainingBatches)

            // Lost receipt retry replays original removedCount=2 while returning empty removedItems so temp files aren't double-deleted
            val replay1 = queue.removeBatchStrict("batch-r1")
            assertTrue(replay1.cleared)
            assertTrue(replay1.replayed)
            assertEquals("batch-r1", replay1.batchId)
            assertEquals(2, replay1.removedCount)
            assertEquals(0, replay1.removedItems.size)
            assertEquals(2, replay1.remainingBatches)

            // Clear batch-r2 and batch-r3 -> cache size is bounded to 2, so oldest (batch-r1) is evicted
            assertTrue(queue.removeBatchStrict("batch-r2").cleared)
            assertTrue(queue.removeBatchStrict("batch-r3").cleared)

            val evicted = queue.removeBatchStrict("batch-r1")
            assertFalse(evicted.cleared)
            assertFalse(evicted.replayed)
            assertEquals(0, evicted.removedCount)

            val stillCached2 = queue.removeBatchStrict("batch-r2")
            assertTrue(stillCached2.cleared)
            assertTrue(stillCached2.replayed)
            assertEquals(1, stillCached2.removedCount)
            assertEquals(0, stillCached2.remainingBatches)

            val stillCached3 = queue.removeBatchStrict("batch-r3")
            assertTrue(stillCached3.cleared)
            assertTrue(stillCached3.replayed)
            assertEquals(1, stillCached3.removedCount)
            assertEquals(0, stillCached3.remainingBatches)
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun m3_notificationClearGuardEnforcesExplicitBasisAndAuditableAccountSwitchIsolation() {
        // 1. Missing both clearReason and serverRevocationConfirmed MUST be rejected
        val missingBoth = NotificationClearGuard.authorizeCredentialClear(
            clearReason = null,
            serverRevocationConfirmedRaw = null,
            isLocallyRegistered = true,
            localDeviceId = "and-dev-1"
        )
        assertFalse(missingBoth.allowed)
        assertEquals("missing_clear_credentials_basis", missingBoth.error)

        // 2. server_revoked with missing, false, or string "true" MUST be rejected
        assertFalse(
            NotificationClearGuard.authorizeCredentialClear(
                NotificationClearGuard.REASON_SERVER_REVOKED,
                null,
                true,
                "and-dev-1"
            ).allowed
        )
        assertFalse(
            NotificationClearGuard.authorizeCredentialClear(
                NotificationClearGuard.REASON_SERVER_REVOKED,
                false,
                true,
                "and-dev-1"
            ).allowed
        )
        assertFalse(
            NotificationClearGuard.authorizeCredentialClear(
                NotificationClearGuard.REASON_SERVER_REVOKED,
                "true",
                true,
                "and-dev-1"
            ).allowed
        )

        // 3. server_revoked with strict boolean true is allowed with auditReason
        val revokedOk = NotificationClearGuard.authorizeCredentialClear(
            NotificationClearGuard.REASON_SERVER_REVOKED,
            true,
            true,
            "and-dev-1"
        )
        assertTrue(revokedOk.allowed)
        assertEquals(NotificationClearGuard.REASON_SERVER_REVOKED, revokedOk.auditReason)

        // 4. confirmed_unregistered MUST be rejected if native credentials or deviceId still exist!
        val fakeUnreg1 = NotificationClearGuard.authorizeCredentialClear(
            NotificationClearGuard.REASON_CONFIRMED_UNREGISTERED,
            null,
            true,
            "and-dev-1"
        )
        assertFalse(fakeUnreg1.allowed)
        assertEquals("local_credentials_present", fakeUnreg1.error)

        val fakeUnreg2 = NotificationClearGuard.authorizeCredentialClear(
            NotificationClearGuard.REASON_CONFIRMED_UNREGISTERED,
            null,
            false,
            "and-dev-1"
        )
        assertFalse(fakeUnreg2.allowed)
        assertEquals("local_credentials_present", fakeUnreg2.error)

        // 5. confirmed_unregistered when truly unregistered & blank deviceId is allowed
        val trueUnreg = NotificationClearGuard.authorizeCredentialClear(
            NotificationClearGuard.REASON_CONFIRMED_UNREGISTERED,
            null,
            false,
            ""
        )
        assertTrue(trueUnreg.allowed)
        assertEquals(NotificationClearGuard.REASON_CONFIRMED_UNREGISTERED, trueUnreg.auditReason)

        // 6. Account-switch isolation requires separate auditable guard with exact expectedDeviceId match
        assertFalse(
            NotificationClearGuard.authorizeAccountSwitchIsolation("wrong", "and-old-1", "and-old-1").allowed
        )
        assertFalse(
            NotificationClearGuard.authorizeAccountSwitchIsolation(
                NotificationClearGuard.REASON_ACCOUNT_SWITCH_ISOLATION,
                "and-other-2",
                "and-old-1"
            ).allowed
        )
        assertFalse(
            NotificationClearGuard.authorizeAccountSwitchIsolation(
                NotificationClearGuard.REASON_ACCOUNT_SWITCH_ISOLATION,
                "",
                "and-old-1"
            ).allowed
        )
        val isoOk = NotificationClearGuard.authorizeAccountSwitchIsolation(
            NotificationClearGuard.REASON_ACCOUNT_SWITCH_ISOLATION,
            "and-old-1",
            "and-old-1"
        )
        assertTrue(isoOk.allowed)
        assertEquals(NotificationClearGuard.REASON_ACCOUNT_SWITCH_ISOLATION, isoOk.auditReason)

        // 7. NotificationPrefs records audit trail on clearCredentials
        val sp = InMemorySharedPreferences()
        assertTrue(
            NotificationPrefs.saveConfig(
                sp = sp,
                serverUrl = OriginGuard.BASE_URL,
                deviceId = "and-old-1",
                deviceToken = "tok-secret-1",
                enabled = true
            )
        )
        assertTrue(NotificationPrefs.isRegistered(sp))
        assertTrue(
            NotificationPrefs.saveConfig(
                sp = sp,
                serverUrl = OriginGuard.BASE_URL,
                enabled = false,
                clearCredentials = true,
                clearAuditReason = NotificationClearGuard.REASON_ACCOUNT_SWITCH_ISOLATION
            )
        )
        assertFalse(NotificationPrefs.isRegistered(sp))
        val status = NotificationPrefs.toStatusJson(sp, hasPermission = true)
        assertEquals("", status.getString("deviceId"))
        assertFalse(status.getBoolean("registered"))
        assertEquals(NotificationClearGuard.REASON_ACCOUNT_SWITCH_ISOLATION, status.getString("lastClearReason"))
        assertTrue(status.getLong("lastClearAt") > 0L)
    }

    // === v2.3.4: Network/DNS Resilience & Friendly Backup Error Classification ===

    @Test
    fun v234_transientRetryRecoversFromDnsAnd502WithoutAborting() {
        var attempts = 0
        val observedWaits = mutableListOf<Triple<Int, Int, Long>>()
        val sleptMs = mutableListOf<Long>()

        val result = PhotoBackupWorker.executeWithTransientRetry(
            retryDelaysMs = longArrayOf(2_000L, 5_000L, 12_000L),
            isStillActive = { true },
            sleepFn = { ms -> sleptMs.add(ms) },
            onRetryWait = { attempt, maxAttempts, delayMs, _ ->
                observedWaits.add(Triple(attempt, maxAttempts, delayMs))
            }
        ) {
            attempts++
            when (attempts) {
                1 -> throw UnknownHostException(
                    "Unable to resolve host \"photos.example.test\": No address associated with hostname"
                )
                2 -> throw PhotoBackupWorker.TransientHttpException(502, "unexpected EOF")
                else -> "recovered"
            }
        }

        assertEquals("recovered", result)
        assertEquals(3, attempts)
        assertEquals(listOf(2_000L, 5_000L), sleptMs)
        assertEquals(listOf(Triple(1, 3, 2_000L), Triple(2, 3, 5_000L)), observedWaits)
    }

    @Test
    fun v234_transientRetryNeverRetriesAuthSecurityOrAbortedSession() {
        var authAttempts = 0
        try {
            PhotoBackupWorker.executeWithTransientRetry(
                retryDelaysMs = longArrayOf(100L, 200L),
                isStillActive = { true },
                sleepFn = { fail("Auth rejection must never sleep/retry") }
            ) {
                authAttempts++
                throw PhotoBackupWorker.ImmichAuthRejectedException(401, "unauthorized")
            }
            fail("Expected ImmichAuthRejectedException")
        } catch (_: PhotoBackupWorker.ImmichAuthRejectedException) {
            assertEquals(1, authAttempts)
        }

        var secAttempts = 0
        try {
            PhotoBackupWorker.executeWithTransientRetry(
                retryDelaysMs = longArrayOf(100L, 200L),
                isStillActive = { true },
                sleepFn = { fail("SecurityException must never sleep/retry") }
            ) {
                secAttempts++
                throw SecurityException("untrusted host")
            }
            fail("Expected SecurityException")
        } catch (_: SecurityException) {
            assertEquals(1, secAttempts)
        }

        val active = AtomicBoolean(true)
        var cancelAttempts = 0
        try {
            PhotoBackupWorker.executeWithTransientRetry(
                retryDelaysMs = longArrayOf(5_000L),
                isStillActive = { active.get() },
                onRetryWait = { _, _, _, _ -> active.set(false) }
            ) {
                cancelAttempts++
                throw UnknownHostException("Unable to resolve host \"photos.example.test\": No address associated with hostname")
            }
            fail("Expected BackupGenerationAbortedException when session cancels during backoff")
        } catch (_: BackupGenerationAbortedException) {
            assertEquals(1, cancelAttempts)
        }
    }

    @Test
    fun v234_friendlyErrorClassifierFormatsDnsNetworkAndServerBusyCleanly() {
        val dnsErr = PhotoBackupWorker.classifyBackupError(
            UnknownHostException(
                "Unable to resolve host \"photos.example.test\": No address associated with hostname"
            )
        )
        assertEquals("dns", dnsErr.category)
        assertTrue(dnsErr.retryable)
        assertFalse("Friendly status must not show raw '备份中断'", dnsErr.statusText == "备份中断")
        assertTrue("Friendly summary should mention DNS/network", dnsErr.userMessage.contains("域名"))
        assertTrue(dnsErr.formatLastError().contains("[detail]"))
        assertTrue(dnsErr.formatLastError().contains("Unable to resolve host"))

        val busyErr = PhotoBackupWorker.classifyBackupError(
            PhotoBackupWorker.TransientHttpException(502, "unexpected EOF")
        )
        assertEquals("server_busy", busyErr.category)
        assertTrue(busyErr.retryable)
        assertTrue(busyErr.userMessage.contains("HTTP 502"))

        val timeoutErr = PhotoBackupWorker.classifyBackupError(
            SocketTimeoutException("Read timed out")
        )
        assertEquals("network", timeoutErr.category)
        assertTrue(timeoutErr.retryable)
    }

    @Test
    fun v234_clearLastErrorClearsStaleErrorWithoutTouchingCredentials() {
        val authDir = File(System.getProperty("java.io.tmpdir"), "fh-v234-clear-err-${System.nanoTime()}")
        authDir.mkdirs()
        try {
            val prefs = InMemorySharedPreferences()
            val store = FileBackupAuthorizationStore(authDir)
            val saved = PhotoBackupPrefs.saveConfig(
                p = prefs,
                apiKey = "immich-key-v234",
                immichEmail = "alice@example.com",
                enabled = true,
                wifiOnly = true,
                chargingOnly = false,
                selectedBuckets = listOf("Camera"),
                authStore = store
            )
            assertTrue(saved.accepted && saved.persisted)

            PhotoBackupPrefs.updateProgress(
                p = prefs,
                isRunning = false,
                current = 12,
                total = 50,
                lastStatus = "网络暂时不稳定，已暂停等待自动续传",
                lastError = "暂时无法解析云相册域名\n[detail] Unable to resolve host",
                expectedGeneration = saved.generation,
                expectedBinding = "alice@example.com",
                authStore = store
            )
            assertTrue(PhotoBackupPrefs.getEffectiveLastError(prefs).contains("Unable to resolve host"))

            assertTrue(PhotoBackupPrefs.clearLastError(prefs))
            assertEquals("", PhotoBackupPrefs.getEffectiveLastError(prefs))
            assertEquals("", PhotoBackupPrefs.getEffectiveLastStatus(prefs))

            val snap = PhotoBackupPrefs.getAccountSnapshot(prefs, store)
            assertTrue(snap.isComplete)
            assertTrue(snap.enabled)
            assertEquals(saved.generation, snap.generation)
            assertEquals("immich-key-v234", snap.apiKey)
        } finally {
            authDir.walkBottomUp().forEach { it.delete() }
        }
    }
}
