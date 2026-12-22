package org.orangehub.app

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

class NotificationPollWorker(
    appContext: Context,
    params: WorkerParameters
) : Worker(appContext, params) {

    private companion object {
        const val DROP_SYNC_TIMEOUT_MS = 8000
        const val DROP_SYNC_JOIN_MS = 10_000L
    }

    override fun doWork(): Result {
        // 小橘传书收件与家庭通知轮询并发：独立线程 + 短超时，慢响应绝不拖慢家庭通知；家庭轮询结束后最多再等一小会收尾
        val dropSync = DropInbox.startBackgroundSync(applicationContext, DROP_SYNC_TIMEOUT_MS)
        try {
            return pollFamilyNotifications()
        } finally {
            try {
                dropSync.join(DROP_SYNC_JOIN_MS)
            } catch (_: InterruptedException) {
            }
        }
    }

    private fun pollFamilyNotifications(): Result {
        val ctx = applicationContext
        if (!NotificationPrefs.isEnabled(ctx) || !NotificationPrefs.isRegistered(ctx)) {
            return Result.success()
        }
        val serverUrl = NotificationPrefs.getServerUrl(ctx)
        val deviceId = NotificationPrefs.getDeviceId(ctx)
        val token = NotificationPrefs.getDeviceToken(ctx)
        val sinceId = NotificationPrefs.getLastEventId(ctx)

        var conn: HttpURLConnection? = null
        return try {
            val url = URL("$serverUrl/api/family/notifications/poll?sinceId=$sinceId")
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = 15000
                readTimeout = 15000
                setRequestProperty("Accept", "application/json")
                setRequestProperty("X-Device-Id", deviceId)
                setRequestProperty("X-Device-Token", token)
            }
            val code = conn.responseCode
            if (code == 401 || code == 403) {
                return Result.success()
            }
            if (code != 200) {
                return Result.retry()
            }
            val text = BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }
            if (!NotificationPrefs.isEnabled(ctx) ||
                !NotificationPrefs.isRegistered(ctx) ||
                NotificationPrefs.getDeviceId(ctx) != deviceId
            ) {
                return Result.success()
            }
            val json = JSONObject(text)
            val arr = json.optJSONArray("events")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val ev = arr.optJSONObject(i) ?: continue
                    val evId = ev.optLong("id", 0L)
                    if (evId > 0 && evId <= NotificationPrefs.getLastEventId(ctx)) continue
                    val title = ev.optString("title", "Orange Hub 新分享")
                    val body = ev.optString("body", "点击查看详情")
                    val target = NotificationDeepLinkValidator.extractTargetFromPayload(ev)
                    val tag = ev.optString("tag", "")
                    if (evId > 0) NotificationPrefs.updateLastEventId(ctx, evId)
                    NotificationHelper.showShareNotification(
                        ctx = ctx,
                        eventId = evId,
                        title = title,
                        body = body,
                        relativeUrl = target,
                        tag = tag
                    )
                }
            }
            Result.success()
        } catch (_: Exception) {
            Result.retry()
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Exception) {
            }
        }
    }
}
