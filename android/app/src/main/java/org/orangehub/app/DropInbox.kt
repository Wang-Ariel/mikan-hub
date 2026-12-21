package org.orangehub.app

import android.Manifest
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

/**
 * 瞬传收件：App 回到前台、后台通知轮询与即时通知服务（瞬传实时流）三条路径都会调用，
 * 发给本机（或发给本人任意设备）的新条目以系统原生通知提醒：文字可一键复制，图片 / 文件可一键保存。
 */
object DropInbox {
    @Volatile
    private var lastSyncAt = 0L

    /** 拉取收件列表并为新条目弹通知（阻塞，调用方负责线程）。 */
    @Synchronized
    fun sync(ctx: Context, timeoutMs: Int = 20000) {
        val app = ctx.applicationContext
        if (!DropApi.hasSession()) return
        val deviceId = DropPrefs.deviceId(app)
        val items = try {
            DropApi.items(deviceId, timeoutMs)
        } catch (e: DropHttpException) {
            return
        }
        lastSyncAt = System.currentTimeMillis()
        val fresh = DropInboxFilter.pick(items, deviceId, DropPrefs.notifiedIds(app), System.currentTimeMillis())
        for (item in fresh) deliver(app, item)
    }

    /**
     * 后台轮询用：独立线程 + 短超时并发拉取小橘传书收件，与家庭通知轮询互不阻塞；调用方最多等 joinMs 收尾。
     */
    fun startBackgroundSync(ctx: Context, timeoutMs: Int): Thread {
        val app = ctx.applicationContext
        return Thread({
            try {
                sync(app, timeoutMs)
            } catch (_: Exception) {
            }
        }, "OrangeDrop-PollSync").apply {
            isDaemon = true
            start()
        }
    }

    fun syncAsync(ctx: Context) {
        val app = ctx.applicationContext
        Thread({
            try {
                sync(app)
            } catch (_: Exception) {
            }
        }, "OrangeDrop-Sync").apply { isDaemon = true }.start()
    }

    /** 实时流推来的单条：同样经过筛选与去重。 */
    fun onStreamItem(ctx: Context, json: JSONObject) {
        val app = ctx.applicationContext
        val item = DropIncoming.parse(json) ?: return
        val deviceId = DropPrefs.deviceId(app)
        val picked = DropInboxFilter.pick(listOf(item), deviceId, DropPrefs.notifiedIds(app), System.currentTimeMillis())
        for (it in picked) deliver(app, it)
    }

    @Synchronized
    private fun deliver(ctx: Context, item: DropIncoming) {
        val notified = DropPrefs.notifiedIds(ctx)
        if (item.id in notified) return
        if (item.isText) DropPrefs.cacheText(ctx, item.id, item.text, item.expiresAt)
        // 只有通知真实发出才标记；无权限 / 通知被关 / notify 抛异常时留待下次同步补发
        DropDelivery.deliver(item, notified, show = { DropNotifier.show(ctx, it) }, markNotified = { DropPrefs.markNotified(ctx, it) })
    }

    // ---------- 实时流（随即时通知服务一起运行，用登录会话 Cookie 连接 /api/drop/events） ----------
    fun runStreamLoop(ctx: Context, isRunning: () -> Boolean, onConn: (HttpURLConnection?) -> Unit) {
        val app = ctx.applicationContext
        var backoffMs = 3000L
        while (isRunning()) {
            var conn: HttpURLConnection? = null
            try {
                val cookie = DropApi.sessionCookie()
                if (cookie == null || DropPrefs.isRemovedRemotely(app)) {
                    sleepQuietly(60000L)
                    continue
                }
                val deviceId = DropDeviceRegistrar.ensureRegistered(app, force = false)
                sync(app)
                conn = (URL(OriginGuard.BASE_URL + "/api/drop/events?deviceId=" + java.net.URLEncoder.encode(deviceId, "UTF-8"))
                    .openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = 15000
                    readTimeout = 65000
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Cache-Control", "no-cache")
                    setRequestProperty("Cookie", cookie)
                }
                onConn(conn)
                val code = conn.responseCode
                if (code == 404) {
                    // 本机登记已在别处被移除：尊重用户意图，不再自动重新登记，直到用户主动用瞬传发送或换号
                    DropPrefs.setRemovedRemotely(app, true)
                    continue
                }
                if (code == 401) {
                    sleepQuietly(60000L)
                    continue
                }
                if (code != 200) throw RuntimeException("HTTP $code")
                backoffMs = 3000L
                BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                    var event = ""
                    val data = StringBuilder()
                    while (isRunning()) {
                        val line = reader.readLine() ?: break
                        when {
                            line.startsWith(":") -> Unit
                            line.startsWith("event:") -> event = line.substring(6).trim()
                            line.startsWith("data:") -> {
                                if (data.isNotEmpty()) data.append('\n')
                                data.append(line.substring(5).trimStart())
                            }
                            line.isEmpty() -> {
                                if (data.isNotEmpty()) handleStreamEvent(app, event, data.toString(), deviceId)
                                event = ""
                                data.setLength(0)
                            }
                        }
                    }
                }
            } catch (_: InterruptedException) {
                break
            } catch (_: Exception) {
                if (!isRunning()) break
                sleepQuietly(backoffMs)
                backoffMs = minOf(backoffMs * 2L, 60000L)
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                }
                onConn(null)
            }
        }
    }

    private fun handleStreamEvent(ctx: Context, event: String, data: String, deviceId: String) {
        try {
            val obj = JSONObject(data)
            when (event) {
                "drop" -> onStreamItem(ctx, obj)
                // 本机在其他设备上被移除：停止自动重新登记，直到用户主动用瞬传发送
                "device_removed" -> if (obj.optString("deviceId") == deviceId) DropPrefs.setRemovedRemotely(ctx, true)
            }
        } catch (_: Exception) {
        }
    }

    private fun sleepQuietly(ms: Long) {
        Thread.sleep(ms)
    }

    fun lastSyncAt(): Long = lastSyncAt
}

object DropNotifier {
    const val CHANNEL_DROP = "orange_drop_inbox"
    const val ACTION_COPY = "${BuildConfig.APPLICATION_ID}.drop.COPY"
    const val ACTION_SAVE = "${BuildConfig.APPLICATION_ID}.drop.SAVE"
    const val EXTRA_ITEM = "${BuildConfig.APPLICATION_ID}.drop.extra.ITEM"
    private const val NOTIFICATION_TAG = "orange_drop"

    fun ensureChannel(ctx: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val ch = NotificationChannel(CHANNEL_DROP, DropBrand.NAME, NotificationManager.IMPORTANCE_HIGH).apply {
            description = "家人或你的其他设备发到本机的文字、图片与文件"
            enableVibration(true)
        }
        nm.createNotificationChannel(ch)
    }

    fun notificationId(itemId: String): Int = itemId.take(8).toLong(16).toInt()

    private fun actionIntent(ctx: Context, action: String, item: DropIncoming): PendingIntent {
        val intent = Intent(ctx, DropActionReceiver::class.java).apply {
            this.action = action
            data = Uri.parse("orange-drop://item/${item.id}")
            putExtra(EXTRA_ITEM, item.toJson().toString())
        }
        return PendingIntent.getBroadcast(ctx, notificationId(item.id) xor action.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /** 仅当有通知权限、通知未被关闭且 notify 成功时返回 true。 */
    fun show(ctx: Context, item: DropIncoming): Boolean {
        if (!NotificationHelper.hasNotificationPermission(ctx)) return false
        if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) return false
        ensureChannel(ctx)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_DROP)?.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        val text = DropNotificationText.of(item, DropSaveLocation.planFor(ctx, item).locationLabel)
        val b = NotificationCompat.Builder(ctx, CHANNEL_DROP)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setWhen(if (item.createdAt > 0) item.createdAt else System.currentTimeMillis())
            .setShowWhen(true)
        if (item.isText) {
            val copy = actionIntent(ctx, ACTION_COPY, item)
            b.setContentTitle(text.title)
                .setContentText(text.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text.body))
                .setContentIntent(copy)
                .addAction(0, "复制", copy)
            DropInboxFilter.singleLink(item.text)?.let { link ->
                val view = Intent(Intent.ACTION_VIEW, Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                b.addAction(0, "打开", PendingIntent.getActivity(ctx, notificationId(item.id), view, PendingIntent.FLAG_IMMUTABLE))
            }
        } else {
            val save = actionIntent(ctx, ACTION_SAVE, item)
            b.setContentTitle(text.title)
                .setContentText(text.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text.body))
                .setContentIntent(save)
                .addAction(0, "保存", save)
        }
        return try {
            NotificationManagerCompat.from(ctx).notify(NOTIFICATION_TAG, notificationId(item.id), b.build())
            true
        } catch (_: Exception) {
            false
        }
    }

    fun cancel(ctx: Context, itemId: String) {
        NotificationManagerCompat.from(ctx).cancel(NOTIFICATION_TAG, notificationId(itemId))
    }

    private fun DropIncoming.toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("kind", kind)
        .put("filename", filename)
        .put("mimeType", mimeType)
        .put("size", size)
        .put("expiresAt", expiresAt)
}

/** 通知按钮：复制文字到剪贴板 / 用已登录会话下载保存到 Download/OrangeHub/（图片同时进入系统相册索引）。 */
class DropActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val app = context.applicationContext
        val raw = intent?.getStringExtra(DropNotifier.EXTRA_ITEM) ?: return
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        val itemId = json.optString("id", "")
        if (!Regex("^[a-f0-9]{32}$").matches(itemId)) return
        when (intent.action) {
            DropNotifier.ACTION_COPY -> {
                val cached = DropPrefs.cachedText(app, itemId)
                if (cached != null) {
                    copy(app, cached)
                    DropNotifier.cancel(app, itemId)
                    return
                }
                val pending = goAsync()
                Thread {
                    try {
                        val text = fetchText(itemId)
                        Handler(Looper.getMainLooper()).post {
                            if (text != null) {
                                copy(app, text)
                                DropNotifier.cancel(app, itemId)
                            } else {
                                toast(app, "该条目已过期或已被删除")
                            }
                        }
                    } finally {
                        pending.finish()
                    }
                }.start()
            }
            DropNotifier.ACTION_SAVE -> {
                val pending = goAsync()
                Thread {
                    try {
                        val msg = save(app, json)
                        Handler(Looper.getMainLooper()).post { toast(app, msg) }
                        if (msg.startsWith("正在保存")) DropNotifier.cancel(app, itemId)
                    } finally {
                        pending.finish()
                    }
                }.start()
            }
        }
    }

    private fun toast(ctx: Context, msg: String) = Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()

    private fun copy(ctx: Context, text: String) {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(DropBrand.NAME, text))
        toast(ctx, "已复制")
    }

    private fun fetchText(itemId: String): String? {
        val cookie = DropApi.sessionCookie() ?: return null
        val conn = (URL("${OriginGuard.BASE_URL}/api/drop/items/$itemId/file").openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 15000
            readTimeout = 20000
            setRequestProperty("Cookie", cookie)
        }
        return try {
            if (conn.responseCode == 200) conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() } else null
        } catch (_: Exception) {
            null
        } finally {
            conn.disconnect()
        }
    }

    private fun save(ctx: Context, json: JSONObject): String {
        val item = DropIncoming.parse(json.put("incoming", true)) ?: return "条目无效"
        if (item.expiresAt in 1..System.currentTimeMillis()) return "该条目已过期"
        val cookie = DropApi.sessionCookie() ?: return "请先打开 Orange Hub 登录"
        val plan = DropSaveLocation.planFor(ctx, item)
        return try {
            val req = DownloadManager.Request(Uri.parse("${OriginGuard.BASE_URL}/api/drop/items/${item.id}/file?download=1")).apply {
                addRequestHeader("Cookie", cookie)
                addRequestHeader("User-Agent", "FamilyHubAndroid/${BuildConfig.VERSION_NAME}")
                setTitle(plan.fileName)
                setDescription(DropBrand.NAME)
                setMimeType(plan.mimeType)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                val rel = "${plan.subDir}/${plan.fileName}"
                if (plan.usePublicDownloads) setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, rel)
                else setDestinationInExternalFilesDir(ctx, Environment.DIRECTORY_DOWNLOADS, rel)
                @Suppress("DEPRECATION")
                if (plan.isImage) allowScanningByMediaScanner()
            }
            (ctx.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
            "正在保存到${if (plan.usePublicDownloads) " " else ""}${plan.locationLabel}，完成后点通知即可打开"
        } catch (e: Exception) {
            "保存失败：${e.message ?: "未知错误"}"
        }
    }
}

/** 按当前系统版本与写权限决定实际保存位置（通知文案与保存动作共用，保证说的就是做的）。 */
object DropSaveLocation {
    fun planFor(ctx: Context, item: DropIncoming): DropSavePlan {
        val legacyWrite = Build.VERSION.SDK_INT < 29 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        return DropSavePlanner.plan(item, Build.VERSION.SDK_INT, legacyWrite)
    }
}
