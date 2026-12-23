package org.orangehub.app

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 瞬传本地状态：本机设备标识、上次发送目标、已通知条目与文字缓存（仅应用私有存储）。 */
object DropPrefs {
    private const val PREFS_NAME = "orange_drop"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_LAST_TARGET = "last_target"
    private const val KEY_LAST_TARGET_OWNER = "last_target_owner"
    private const val KEY_USER_ID = "user_id"
    private const val KEY_LAST_REGISTER_AT = "last_register_at"
    private const val KEY_REMOVED_REMOTELY = "removed_remotely"
    private const val KEY_SESSION_FP = "session_fp"
    private const val KEY_NOTIFIED = "notified_ids"
    private const val TEXT_PREFIX = "text:"
    private const val MAX_NOTIFIED = 300
    private const val MAX_TEXTS = 40

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @Synchronized
    fun deviceId(ctx: Context): String {
        val sp = prefs(ctx)
        val existing = sp.getString(KEY_DEVICE_ID, "").orEmpty()
        if (Regex("^[A-Za-z0-9_-]{16,64}$").matches(existing)) return existing
        val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val id = "and-" + bytes.joinToString("") { "%02x".format(it) }
        sp.edit().putString(KEY_DEVICE_ID, id).commit()
        return id
    }

    fun lastTarget(ctx: Context): String? = prefs(ctx).getString(KEY_LAST_TARGET, null)

    /** 上次目标所属账号；旧版本只记了目标时，回退为本机登记的账号（换号登记时两者会一起被清掉）。 */
    fun lastTargetOwner(ctx: Context): String? {
        val sp = prefs(ctx)
        return sp.getString(KEY_LAST_TARGET_OWNER, null) ?: sp.getString(KEY_USER_ID, null)
    }

    fun setLastTarget(ctx: Context, key: String, ownerId: String) =
        prefs(ctx).edit().putString(KEY_LAST_TARGET, key).putString(KEY_LAST_TARGET_OWNER, ownerId).apply()

    /** 本机最近一次登记成功时的账号 id。 */
    fun userId(ctx: Context): String = prefs(ctx).getString(KEY_USER_ID, "").orEmpty()

    fun lastRegisterAt(ctx: Context): Long = prefs(ctx).getLong(KEY_LAST_REGISTER_AT, 0L)
    fun isRemovedRemotely(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_REMOVED_REMOTELY, false)
    fun setRemovedRemotely(ctx: Context, removed: Boolean) =
        prefs(ctx).edit().putBoolean(KEY_REMOVED_REMOTELY, removed).putLong(KEY_LAST_REGISTER_AT, 0L).apply()

    fun sessionFingerprint(ctx: Context): String = prefs(ctx).getString(KEY_SESSION_FP, "").orEmpty()

    /** 登记成功：记录账号与会话指纹；换了账号就清空上次目标、通知记录与文字缓存，避免串号。 */
    @Synchronized
    fun onRegistered(ctx: Context, userId: String, sessionFp: String) {
        val sp = prefs(ctx)
        val ed = sp.edit()
            .putLong(KEY_LAST_REGISTER_AT, System.currentTimeMillis())
            .putBoolean(KEY_REMOVED_REMOTELY, false)
            .putString(KEY_SESSION_FP, sessionFp)
        if (userId.isNotEmpty() && sp.getString(KEY_USER_ID, "") != userId) {
            ed.remove(KEY_LAST_TARGET).remove(KEY_LAST_TARGET_OWNER).remove(KEY_NOTIFIED)
            for (k in sp.all.keys) if (k.startsWith(TEXT_PREFIX)) ed.remove(k)
            ed.putString(KEY_USER_ID, userId)
        }
        ed.apply()
    }

    @Synchronized
    fun notifiedIds(ctx: Context): Set<String> {
        val raw = prefs(ctx).getString(KEY_NOTIFIED, "[]").orEmpty()
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).map { arr.optString(it) }.toSet()
        } catch (_: Exception) {
            emptySet()
        }
    }

    @Synchronized
    fun markNotified(ctx: Context, id: String) {
        val raw = prefs(ctx).getString(KEY_NOTIFIED, "[]").orEmpty()
        val list = try {
            val arr = JSONArray(raw)
            (0 until arr.length()).map { arr.optString(it) }.toMutableList()
        } catch (_: Exception) {
            mutableListOf()
        }
        if (id in list) return
        list.add(id)
        while (list.size > MAX_NOTIFIED) list.removeAt(0)
        prefs(ctx).edit().putString(KEY_NOTIFIED, JSONArray(list).toString()).apply()
    }

    /** 文字条目缓存到本地，点「复制」时无需联网；条目过期后清除。 */
    @Synchronized
    fun cacheText(ctx: Context, id: String, text: String, expiresAt: Long) {
        val sp = prefs(ctx)
        val ed = sp.edit()
        val now = System.currentTimeMillis()
        val entries = sp.all.filterKeys { it.startsWith(TEXT_PREFIX) }.mapNotNull { (k, v) ->
            try {
                val o = JSONObject(v as String)
                Triple(k, o.optLong("exp", 0L), o.optLong("at", 0L))
            } catch (_: Exception) {
                Triple(k, 0L, 0L)
            }
        }
        for ((k, exp, _) in entries) if (exp in 1..now) ed.remove(k)
        val live = entries.filter { it.second == 0L || it.second > now }.sortedBy { it.third }
        if (live.size >= MAX_TEXTS) for (e in live.take(live.size - MAX_TEXTS + 1)) ed.remove(e.first)
        ed.putString(TEXT_PREFIX + id, JSONObject().put("t", text).put("exp", expiresAt).put("at", now).toString()).apply()
    }

    fun cachedText(ctx: Context, id: String): String? {
        val raw = prefs(ctx).getString(TEXT_PREFIX + id, null) ?: return null
        return try {
            val o = JSONObject(raw)
            val exp = o.optLong("exp", 0L)
            if (exp in 1..System.currentTimeMillis()) null else o.optString("t", "")
        } catch (_: Exception) {
            null
        }
    }
}

class DropHttpException(val status: Int, val error: String, message: String) : Exception(message)

/**
 * 瞬传 HTTP 客户端：只访问编译期固定的 Orange Hub 源站，鉴权只用 WebView 里现有的登录会话 Cookie（零令牌）。
 * 原生请求不带 Origin，服务端按「非浏览器请求」放行同源校验。
 */
object DropApi {
    private val BASE_URL = OriginGuard.BASE_URL
    private const val UA_PREFIX = "FamilyHubAndroid/"

    /** WebView CookieManager 统一在主线程读取（后台线程等待最多 5 秒）。 */
    fun sessionCookie(): String? {
        val read = {
            try {
                CookieManager.getInstance().getCookie(BASE_URL)?.takeIf { it.contains("access_token=") }
            } catch (_: Throwable) {
                null
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) return read()
        var out: String? = null
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            out = read()
            latch.countDown()
        }
        latch.await(5, TimeUnit.SECONDS)
        return out
    }

    fun hasSession(): Boolean = sessionCookie() != null

    /** 会话指纹（只存哈希，不落地 Cookie 本身）：登录 / 换号后据此立即重新登记。 */
    fun fingerprint(cookie: String?): String {
        val token = cookie?.split(';')?.map { it.trim() }?.firstOrNull { it.startsWith("access_token=") } ?: return ""
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8))
        return digest.take(12).joinToString("") { "%02x".format(it) }
    }

    private fun open(path: String, method: String, cookie: String, timeoutMs: Int = 20000): HttpURLConnection =
        (URL(BASE_URL + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            instanceFollowRedirects = false
            connectTimeout = minOf(15000, timeoutMs)
            readTimeout = timeoutMs
            useCaches = false
            setRequestProperty("Cookie", cookie)
            setRequestProperty("Accept", "application/json")
            setRequestProperty("User-Agent", UA_PREFIX + BuildConfig.VERSION_NAME)
        }

    private fun readText(conn: HttpURLConnection): Pair<Int, String> {
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        return code to stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
    }

    private fun readJson(conn: HttpURLConnection): JSONObject {
        val (code, text) = readText(conn)
        val json = try {
            JSONObject(text.ifBlank { "{}" })
        } catch (_: Exception) {
            JSONObject()
        }
        if (code !in 200..299) {
            throw DropHttpException(code, json.optString("error", "http_$code"), json.optString("message", "").ifBlank { "服务器返回 $code" })
        }
        return json
    }

    private fun requireCookie(): String = sessionCookie() ?: throw DropHttpException(401, "auth_required", "请先登录 Orange Hub")

    private fun postJson(path: String, body: JSONObject, created: Boolean = false): JSONObject {
        val conn = open(path, "POST", requireCookie())
        try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            val bytes = body.toString().toByteArray(Charsets.UTF_8)
            conn.setFixedLengthStreamingMode(bytes.size)
            conn.outputStream.use { it.write(bytes) }
            return if (created) readCreated(conn) else readJson(conn)
        } finally {
            conn.disconnect()
        }
    }

    /** 发件响应：非 2xx 按错误抛出；2xx 也必须带回有效条目 id，否则判发送失败（杜绝静默假成功）。 */
    private fun readCreated(conn: HttpURLConnection): JSONObject {
        val (code, text) = readText(conn)
        if (code !in 200..299) {
            val json = try {
                JSONObject(text.ifBlank { "{}" })
            } catch (_: Exception) {
                JSONObject()
            }
            throw DropHttpException(code, json.optString("error", "http_$code"), json.optString("message", "").ifBlank { "服务器返回 $code" })
        }
        DropCreated.requireItemId(text)
        return JSONObject(text)
    }

    fun register(deviceId: String, name: String): JSONObject =
        postJson("/api/drop/devices/register", JSONObject().put("deviceId", deviceId).put("name", name).put("platform", "android"))

    fun devices(deviceId: String): DropDirectory {
        val conn = open("/api/drop/devices?device=" + java.net.URLEncoder.encode(deviceId, "UTF-8"), "GET", requireCookie())
        try {
            return DropDirectory.parse(readJson(conn))
        } finally {
            conn.disconnect()
        }
    }

    /** 只拉发给本人的收件（direction=incoming），自己的大量发件不会把离线收件挤出 limit。 */
    fun items(deviceId: String, timeoutMs: Int = 20000): List<DropIncoming> {
        val conn = open(
            "/api/drop/items?direction=incoming&limit=100&device=" + java.net.URLEncoder.encode(deviceId, "UTF-8"),
            "GET",
            requireCookie(),
            timeoutMs
        )
        try {
            return DropIncoming.parseList(readJson(conn))
        } finally {
            conn.disconnect()
        }
    }

    private fun targetFields(target: DropTarget): List<Pair<String, String>> = when (target) {
        is DropTarget.Device -> listOf("toUserId" to target.userId, "toDeviceId" to target.deviceId)
        is DropTarget.Person -> listOf("toUserId" to target.userId)
    }

    fun sendText(fromDeviceId: String, target: DropTarget, text: String): JSONObject {
        val body = JSONObject().put("fromDeviceId", fromDeviceId).put("text", text)
        for ((k, v) in targetFields(target)) body.put(k, v)
        return postJson("/api/drop/items", body, created = true)
    }

    /** 流式 multipart 上传：已知大小时定长，未知大小时分块；超过 50 MB 立即中止。 */
    fun sendFile(
        fromDeviceId: String,
        target: DropTarget,
        input: InputStream,
        filename: String,
        mime: String,
        size: Long?,
        onProgress: (Long) -> Unit
    ): JSONObject {
        val boundary = "----OrangeDrop" + ByteArray(12).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val head = StringBuilder()
        head.append(DropMultipart.fieldPart(boundary, "fromDeviceId", fromDeviceId))
        for ((k, v) in targetFields(target)) head.append(DropMultipart.fieldPart(boundary, k, v))
        head.append(DropMultipart.filePartHeader(boundary, filename, mime))
        val headBytes = head.toString().toByteArray(Charsets.UTF_8)
        val tailBytes = DropMultipart.tail(boundary).toByteArray(Charsets.UTF_8)
        val conn = open("/api/drop/items", "POST", requireCookie(), timeoutMs = 120000)
        try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
            if (size != null && size >= 0) conn.setFixedLengthStreamingMode(headBytes.size + size + tailBytes.size)
            else conn.setChunkedStreamingMode(64 * 1024)
            conn.outputStream.use { out -> copyBounded(input, out, headBytes, tailBytes, onProgress) }
            return readCreated(conn)
        } finally {
            conn.disconnect()
        }
    }

    private fun copyBounded(input: InputStream, out: OutputStream, head: ByteArray, tail: ByteArray, onProgress: (Long) -> Unit) {
        out.write(head)
        val buf = ByteArray(64 * 1024)
        var sent = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            sent += n
            if (sent > DropLimits.MAX_FILE_BYTES) throw DropHttpException(413, "file_too_large", "超过 50 MB")
            out.write(buf, 0, n)
            onProgress(sent)
        }
        out.write(tail)
    }
}

/** App 启动 / 回到前台时静默登记本机（无需打开任何网页）；被其他设备移除后不再自动登记，直到用户主动发送。 */
object DropDeviceRegistrar {
    private const val MIN_INTERVAL_MS = 30L * 60 * 1000
    private const val SYNC_MIN_INTERVAL_MS = 15_000L
    private val executor = Executors.newSingleThreadExecutor()

    fun defaultName(ctx: Context): String {
        val sys = try {
            Settings.Global.getString(ctx.contentResolver, Settings.Global.DEVICE_NAME)
        } catch (_: Exception) {
            null
        }
        return DropFormat.friendlyDeviceName(sys, Build.MANUFACTURER, Build.MODEL)
    }

    /** 阻塞登记；返回本机 deviceId。force=true 用于用户主动发送（包括被远程移除后重新登记）。 */
    fun ensureRegistered(ctx: Context, force: Boolean): String {
        val app = ctx.applicationContext
        val id = DropPrefs.deviceId(app)
        val fp = DropApi.fingerprint(DropApi.sessionCookie())
        if (!force && fp == DropPrefs.sessionFingerprint(app)) {
            if (DropPrefs.isRemovedRemotely(app)) return id
            if (System.currentTimeMillis() - DropPrefs.lastRegisterAt(app) < MIN_INTERVAL_MS) return id
        }
        val res = DropApi.register(id, defaultName(app))
        DropPrefs.onRegistered(app, res.optJSONObject("me")?.optString("id", "").orEmpty(), fp)
        return id
    }

    fun registerAsync(ctx: Context) {
        val app = ctx.applicationContext
        executor.execute {
            try {
                if (!DropApi.hasSession()) return@execute
                ensureRegistered(app, force = false)
                if (System.currentTimeMillis() - DropInbox.lastSyncAt() > SYNC_MIN_INTERVAL_MS) DropInbox.sync(app)
            } catch (_: Exception) {
            }
        }
    }
}
