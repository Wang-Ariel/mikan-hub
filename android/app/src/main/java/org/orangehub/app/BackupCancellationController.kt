package org.orangehub.app

import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class BackupGenerationAbortedException(message: String = "backup_generation_changed") : RuntimeException(message)

/**
 * Tracks a single in-flight backup execution tied to a captured account generation & binding.
 * Revocation or worker stop cancels this handle and immediately disconnects any active socket.
 */
class BackupCancellationHandle(
    val id: UUID = UUID.randomUUID(),
    val generation: Long,
    val binding: String
) {
    private val cancelled = AtomicBoolean(false)
    private val activeConnection = AtomicReference<HttpURLConnection?>(null)

    val isCancelled: Boolean
        get() = cancelled.get()

    fun attachConnection(conn: HttpURLConnection) {
        activeConnection.set(conn)
        if (cancelled.get()) {
            if (activeConnection.compareAndSet(conn, null)) {
                try {
                    conn.disconnect()
                } catch (_: Exception) {
                }
            }
            throw BackupGenerationAbortedException()
        }
    }

    fun detachConnection(conn: HttpURLConnection) {
        activeConnection.compareAndSet(conn, null)
    }

    fun cancel() {
        cancelled.set(true)
        val conn = activeConnection.getAndSet(null)
        if (conn != null) {
            try {
                conn.disconnect()
            } catch (_: Exception) {
            }
        }
    }
}

object ActiveBackupRegistry {
    private val handles = ConcurrentHashMap<UUID, BackupCancellationHandle>()

    fun register(generation: Long, binding: String): BackupCancellationHandle {
        val h = BackupCancellationHandle(generation = generation, binding = binding)
        handles[h.id] = h
        return h
    }

    fun unregister(handle: BackupCancellationHandle) {
        handles.remove(handle.id)
    }

    fun hasActiveGeneration(generation: Long, binding: String): Boolean {
        return handles.values.any {
            !it.isCancelled &&
                it.generation == generation &&
                it.binding.equals(binding, ignoreCase = true)
        }
    }

    fun cancelGeneration(generation: Long) {
        for (h in handles.values) {
            if (h.generation == generation) {
                h.cancel()
            }
        }
    }

    fun cancelAllExcept(activeGeneration: Long) {
        for (h in handles.values) {
            if (h.generation != activeGeneration) {
                h.cancel()
            }
        }
    }

    fun cancelAll() {
        for (h in handles.values) {
            h.cancel()
        }
    }
}

/**
 * Pure-JVM HTTP transfer primitives used by PhotoBackupWorker so in-flight cancellation
 * during blocked dedup requests and slow streaming uploads is both enforced and unit-tested.
 */
object BackupHttpExecutor {
    private const val STREAM_CHUNK_BYTES = 16384
    private const val MAX_ERROR_BODY_BYTES = 16384
    internal const val DEFAULT_ERROR_BODY_TIMEOUT_MS = 2000L

    private val errorBodyReaderPool = Executors.newCachedThreadPool { r ->
        Thread(r, "backup-err-body-reader").apply { isDaemon = true }
    }

    data class HttpResponseData(
        val statusCode: Int,
        val bodyText: String
    )

    private data class ErrorBodyReadResult(
        val bodyText: String,
        val timedOut: Boolean
    )

    private fun readResponseBodyBestEffortForError(
        conn: HttpURLConnection,
        code: Int,
        checkActive: () -> Unit,
        errorBodyTimeoutMs: Long = DEFAULT_ERROR_BODY_TIMEOUT_MS
    ): ErrorBodyReadResult {
        if (code in 200..299) {
            val stream = conn.inputStream ?: return ErrorBodyReadResult("", false)
            val text = stream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                while (true) {
                    checkActive()
                    val read = input.read(buf)
                    if (read <= 0) break
                    checkActive()
                    out.write(buf, 0, read)
                }
                out.toString(Charsets.UTF_8.name())
            }
            return ErrorBodyReadResult(text, false)
        }

        // Authoritative 401 does not need error-body parsing; never risk stalling on a broken 401 body (R1-N2).
        if (code == 401) {
            return ErrorBodyReadResult("", false)
        }

        // For other non-2xx responses (including 403 where we inspect for missing user.read scope),
        // read the error body best-effort with a strict wall-clock cap so a stalled or failing
        // error body can NEVER hide or delay the already-received HTTP status code (R1-N2).
        val errStream = try {
            conn.errorStream
        } catch (_: Exception) {
            null
        } ?: return ErrorBodyReadResult("", false)

        val out = ByteArrayOutputStream()
        val readerFuture = errorBodyReaderPool.submit {
            try {
                errStream.use { input ->
                    val buf = ByteArray(4096)
                    var total = 0
                    while (total < MAX_ERROR_BODY_BYTES && !Thread.currentThread().isInterrupted) {
                        val maxToRead = minOf(buf.size, MAX_ERROR_BODY_BYTES - total)
                        val read = input.read(buf, 0, maxToRead)
                        if (read <= 0) break
                        synchronized(out) {
                            out.write(buf, 0, read)
                        }
                        total += read
                    }
                }
            } catch (_: Exception) {
                // Swallow body read errors so the already-received HTTP status is preserved.
            }
        }

        var timedOut = false
        val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(maxOf(errorBodyTimeoutMs, 50L))
        try {
            while (!readerFuture.isDone) {
                checkActive()
                val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime())
                if (remainingMs <= 0L) {
                    timedOut = true
                    readerFuture.cancel(true)
                    // Offload disconnect so a synchronized MeteredStream/BufferedInputStream lock
                    // inside the stalled reader thread cannot block the caller from returning code.
                    errorBodyReaderPool.execute {
                        try {
                            conn.disconnect()
                        } catch (_: Exception) {
                        }
                    }
                    break
                }
                try {
                    readerFuture.get(minOf(remainingMs, 50L), TimeUnit.MILLISECONDS)
                    break
                } catch (_: java.util.concurrent.TimeoutException) {
                    // Loop to re-check cancellation and overall errorBodyTimeoutMs deadline.
                } catch (_: Exception) {
                    break
                }
            }
        } catch (e: BackupGenerationAbortedException) {
            readerFuture.cancel(true)
            errorBodyReaderPool.execute {
                try {
                    conn.disconnect()
                } catch (_: Exception) {
                }
            }
            throw e
        }
        checkActive()
        val text = synchronized(out) {
            try {
                out.toString(Charsets.UTF_8.name())
            } catch (_: Exception) {
                ""
            }
        }
        return ErrorBodyReadResult(text, timedOut)
    }

    fun executeJsonGet(
        targetUrl: URL,
        apiKey: String,
        handle: BackupCancellationHandle,
        isStillActive: () -> Boolean,
        connectTimeoutMs: Int = 15000,
        readTimeoutMs: Int = 20000,
        errorBodyTimeoutMs: Long = DEFAULT_ERROR_BODY_TIMEOUT_MS
    ): HttpResponseData {
        fun checkActive() {
            if (handle.isCancelled || !isStillActive()) {
                handle.cancel()
                throw BackupGenerationAbortedException()
            }
        }

        checkActive()
        val conn = (targetUrl.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
            setRequestProperty("x-api-key", apiKey)
            setRequestProperty("Accept", "application/json")
        }
        var asyncDisconnect = false
        try {
            handle.attachConnection(conn)
            checkActive()
            val code = conn.responseCode
            checkActive()
            val bodyRes = readResponseBodyBestEffortForError(conn, code, ::checkActive, errorBodyTimeoutMs)
            asyncDisconnect = bodyRes.timedOut
            checkActive()
            return HttpResponseData(code, bodyRes.bodyText)
        } catch (e: BackupGenerationAbortedException) {
            throw e
        } catch (e: Exception) {
            if (handle.isCancelled || !isStillActive()) {
                throw BackupGenerationAbortedException()
            }
            throw e
        } finally {
            handle.detachConnection(conn)
            if (!asyncDisconnect) {
                try {
                    conn.disconnect()
                } catch (_: Exception) {
                }
            }
        }
    }

    fun executeJsonPost(
        targetUrl: URL,
        apiKey: String,
        payloadBytes: ByteArray,
        handle: BackupCancellationHandle,
        isStillActive: () -> Boolean,
        connectTimeoutMs: Int = 20000,
        readTimeoutMs: Int = 30000,
        errorBodyTimeoutMs: Long = DEFAULT_ERROR_BODY_TIMEOUT_MS
    ): HttpResponseData {
        fun checkActive() {
            if (handle.isCancelled || !isStillActive()) {
                handle.cancel()
                throw BackupGenerationAbortedException()
            }
        }

        checkActive()
        val conn = (targetUrl.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            instanceFollowRedirects = false
            doOutput = true
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
            setRequestProperty("x-api-key", apiKey)
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Accept", "application/json")
        }
        var asyncDisconnect = false
        try {
            handle.attachConnection(conn)
            checkActive()
            conn.outputStream.use { out ->
                checkActive()
                out.write(payloadBytes)
                out.flush()
            }
            checkActive()
            val code = conn.responseCode
            checkActive()
            val bodyRes = readResponseBodyBestEffortForError(conn, code, ::checkActive, errorBodyTimeoutMs)
            asyncDisconnect = bodyRes.timedOut
            checkActive()
            return HttpResponseData(code, bodyRes.bodyText)
        } catch (e: BackupGenerationAbortedException) {
            throw e
        } catch (e: Exception) {
            if (handle.isCancelled || !isStillActive()) {
                throw BackupGenerationAbortedException()
            }
            throw e
        } finally {
            handle.detachConnection(conn)
            if (!asyncDisconnect) {
                try {
                    conn.disconnect()
                } catch (_: Exception) {
                }
            }
        }
    }

    fun executeStreamingMultipartUpload(
        targetUrl: URL,
        apiKey: String,
        boundary: String,
        headBytes: ByteArray,
        mediaStreamProvider: () -> InputStream,
        tailBytes: ByteArray,
        handle: BackupCancellationHandle,
        isStillActive: () -> Boolean,
        connectTimeoutMs: Int = 30000,
        readTimeoutMs: Int = 300000,
        errorBodyTimeoutMs: Long = DEFAULT_ERROR_BODY_TIMEOUT_MS
    ): HttpResponseData {
        fun checkActive() {
            if (handle.isCancelled || !isStillActive()) {
                handle.cancel()
                throw BackupGenerationAbortedException()
            }
        }

        checkActive()
        val conn = (targetUrl.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            instanceFollowRedirects = false
            doOutput = true
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
            setChunkedStreamingMode(STREAM_CHUNK_BYTES)
            setRequestProperty("x-api-key", apiKey)
            setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
            setRequestProperty("Accept", "application/json")
        }

        var asyncDisconnect = false
        try {
            handle.attachConnection(conn)
            checkActive()
            BufferedOutputStream(conn.outputStream, STREAM_CHUNK_BYTES).use { out ->
                checkActive()
                out.write(headBytes)
                mediaStreamProvider().use { input ->
                    val buf = ByteArray(STREAM_CHUNK_BYTES)
                    while (true) {
                        checkActive()
                        val read = input.read(buf)
                        if (read <= 0) break
                        checkActive()
                        out.write(buf, 0, read)
                        out.flush()
                    }
                }
                checkActive()
                out.write(tailBytes)
                out.flush()
            }

            checkActive()
            val code = conn.responseCode
            checkActive()
            val bodyRes = readResponseBodyBestEffortForError(conn, code, ::checkActive, errorBodyTimeoutMs)
            asyncDisconnect = bodyRes.timedOut
            checkActive()
            return HttpResponseData(code, bodyRes.bodyText)
        } catch (e: BackupGenerationAbortedException) {
            throw e
        } catch (e: Exception) {
            if (handle.isCancelled || !isStillActive()) {
                throw BackupGenerationAbortedException()
            }
            throw e
        } finally {
            handle.detachConnection(conn)
            if (!asyncDisconnect) {
                try {
                    conn.disconnect()
                } catch (_: Exception) {
                }
            }
        }
    }
}
