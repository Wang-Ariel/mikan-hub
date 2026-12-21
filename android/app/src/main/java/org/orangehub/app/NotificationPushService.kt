package org.orangehub.app

import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

class NotificationPushService : Service() {

    @Volatile
    private var running = false

    @Volatile
    private var activeConn: HttpURLConnection? = null

    private var workerThread: Thread? = null

    @Volatile
    private var dropConn: HttpURLConnection? = null

    private var dropThread: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        NotificationHelper.ensureChannels(this)
        if (!NotificationPrefs.isEnabled(this) || !NotificationPrefs.isInstantMode(this) || !NotificationPrefs.isRegistered(this)) {
            stopSelf()
            return START_NOT_STICKY
        }

        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            this.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            41001,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val ongoing = NotificationCompat.Builder(this, NotificationHelper.CHANNEL_SERVICE)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Orange Hub 实时通知运行中")
            .setContentText("可在 App「我的 → 消息通知」切换为省电模式")
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(pi)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NotificationHelper.FOREGROUND_NOTIFICATION_ID,
                ongoing,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NotificationHelper.FOREGROUND_NOTIFICATION_ID, ongoing)
        }

        if (!running) {
            running = true
            NotificationPrefs.setServiceState(this, true, "")
            NotificationHelper.broadcastStatus(this)
            workerThread = Thread({ runSseLoop() }, "FamilyHub-SSE").apply {
                isDaemon = true
                start()
            }
            // 瞬传实时收件：用登录会话连接 /api/drop/stream，发给本机的新条目 1-2 秒内弹通知
            dropThread = Thread({
                DropInbox.runStreamLoop(this, isRunning = { running }, onConn = { dropConn = it })
            }, "OrangeDrop-SSE").apply {
                isDaemon = true
                start()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        try {
            activeConn?.disconnect()
        } catch (_: Exception) {
        }
        activeConn = null
        workerThread?.interrupt()
        workerThread = null
        try {
            dropConn?.disconnect()
        } catch (_: Exception) {
        }
        dropConn = null
        dropThread?.interrupt()
        dropThread = null
        NotificationPrefs.setServiceState(this, false)
        NotificationHelper.broadcastStatus(this)
        super.onDestroy()
    }

    private fun runSseLoop() {
        var backoffMs = 3000L
        while (running) {
            if (!NotificationPrefs.isEnabled(this) || !NotificationPrefs.isInstantMode(this) || !NotificationPrefs.isRegistered(this)) {
                stopSelf()
                break
            }
            val serverUrl = NotificationPrefs.getServerUrl(this)
            val deviceId = NotificationPrefs.getDeviceId(this)
            val token = NotificationPrefs.getDeviceToken(this)
            val sinceId = NotificationPrefs.getLastEventId(this)

            var conn: HttpURLConnection? = null
            try {
                val url = URL("$serverUrl/api/family/notifications/stream?sinceId=$sinceId")
                conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = 15000
                    readTimeout = 65000 // > 25s server ping interval
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Cache-Control", "no-cache")
                    setRequestProperty("X-Device-Id", deviceId)
                    setRequestProperty("X-Device-Token", token)
                    if (sinceId > 0) setRequestProperty("Last-Event-ID", sinceId.toString())
                }
                activeConn = conn
                val code = conn.responseCode
                if (code == 401 || code == 403) {
                    NotificationPrefs.setServiceState(this, false, "设备凭据已失效，请重新开启通知")
                    NotificationHelper.broadcastStatus(this)
                    stopSelf()
                    break
                }
                if (code != 200) {
                    throw RuntimeException("HTTP $code")
                }

                backoffMs = 3000L
                NotificationPrefs.setServiceState(this, true, "")
                NotificationHelper.broadcastStatus(this)

                BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                    var eventId = 0L
                    var eventName = ""
                    val dataBuf = StringBuilder()

                    while (running) {
                        val line = reader.readLine() ?: break
                        when {
                            line.startsWith(":") -> {
                                // keepalive comment
                            }
                            line.startsWith("id:") -> {
                                eventId = line.substring(3).trim().toLongOrNull() ?: 0L
                            }
                            line.startsWith("event:") -> {
                                eventName = line.substring(6).trim()
                            }
                            line.startsWith("data:") -> {
                                if (dataBuf.isNotEmpty()) dataBuf.append('\n')
                                dataBuf.append(line.substring(5).trimStart())
                            }
                            line.isEmpty() -> {
                                if (dataBuf.isNotEmpty() && (eventName.isEmpty() || eventName == "notification")) {
                                    handleEventJson(deviceId, eventId, dataBuf.toString())
                                }
                                eventId = 0L
                                eventName = ""
                                dataBuf.setLength(0)
                            }
                        }
                    }
                }
            } catch (_: InterruptedException) {
                break
            } catch (e: Exception) {
                if (!running) break
                NotificationPrefs.setServiceState(this, true, "")
                try {
                    Thread.sleep(backoffMs)
                } catch (_: InterruptedException) {
                    break
                }
                backoffMs = minOf(backoffMs * 2L, 30000L)
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                }
                if (activeConn === conn) activeConn = null
            }
        }
    }

    private fun handleEventJson(expectedDeviceId: String, headerId: Long, rawJson: String) {
        try {
            if (!running ||
                !NotificationPrefs.isEnabled(this) ||
                !NotificationPrefs.isRegistered(this) ||
                NotificationPrefs.getDeviceId(this) != expectedDeviceId
            ) {
                return
            }
            val obj = JSONObject(rawJson)
            val evId = obj.optLong("id", headerId)
            if (evId > 0 && evId <= NotificationPrefs.getLastEventId(this)) return
            val title = obj.optString("title", "Orange Hub 新分享")
            val body = obj.optString("body", "点击查看详情")
            val target = NotificationDeepLinkValidator.extractTargetFromPayload(obj)
            val tag = obj.optString("tag", "")
            if (evId > 0) NotificationPrefs.updateLastEventId(this, evId)
            NotificationHelper.showShareNotification(
                ctx = this,
                eventId = if (evId > 0) evId else 0L,
                title = title,
                body = body,
                relativeUrl = target,
                tag = tag
            )
        } catch (_: Exception) {
        }
    }
}
