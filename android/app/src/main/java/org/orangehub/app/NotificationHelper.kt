package org.orangehub.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.UUID
import java.util.concurrent.TimeUnit

object NotificationHelper {
    const val CHANNEL_SHARES = "family_hub_shares"
    const val CHANNEL_SERVICE = "family_hub_push_status"
    const val FOREGROUND_NOTIFICATION_ID = NotificationDeepLinkIds.FOREGROUND_NOTIFICATION_ID
    const val NOTIFICATION_TAG = NotificationDeepLinkIds.NOTIFICATION_TAG
    const val ACTION_STATUS_CHANGED = "${BuildConfig.APPLICATION_ID}.NOTIFICATION_STATUS"
    const val ACTION_OPEN_NOTIFICATION_DEEPLINK = NotificationDeepLinkIds.ACTION_OPEN_NOTIFICATION_DEEPLINK
    const val EXTRA_NOTIFICATION_TARGET = "${BuildConfig.APPLICATION_ID}.extra.NOTIFICATION_TARGET"
    const val EXTRA_NOTIFICATION_EVENT_ID = "${BuildConfig.APPLICATION_ID}.extra.NOTIFICATION_EVENT_ID"
    const val EXTRA_NOTIFICATION_TOKEN = "${BuildConfig.APPLICATION_ID}.extra.NOTIFICATION_TOKEN"
    const val EXTRA_NOTIFICATION_MAC = "${BuildConfig.APPLICATION_ID}.extra.NOTIFICATION_MAC"

    private const val PERIODIC_POLL_NAME = "family_hub_notif_poll_periodic"
    private const val ONETIME_POLL_NAME = "family_hub_notif_poll_now"

    fun hasNotificationPermission(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            ctx,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun ensureChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val sharesChannel = NotificationChannel(
            CHANNEL_SHARES,
            "家庭分享提醒",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "家人分享新文件或网页时的实时系统通知"
            enableVibration(true)
        }
        nm.createNotificationChannel(sharesChannel)

        val svcChannel = NotificationChannel(
            CHANNEL_SERVICE,
            "后台实时通知服务",
            NotificationManager.IMPORTANCE_MIN
        ).apply {
            description = "保持与家庭服务器的轻量连接以实现 1-2 秒即时通知（可在系统设置中隐藏）"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        nm.createNotificationChannel(svcChannel)
    }

    fun showShareNotification(
        ctx: Context,
        eventId: Long,
        title: String,
        body: String,
        relativeUrl: String,
        tag: String = ""
    ) {
        if (!hasNotificationPermission(ctx)) return
        if (!NotificationPrefs.isEnabled(ctx) || !NotificationPrefs.isRegistered(ctx)) return
        ensureChannels(ctx)

        val base = NotificationPrefs.getServerUrl(ctx)
        val validated = NotificationDeepLinkValidator.validate(relativeUrl, base)
        val safeIntentTarget = validated.canonicalPath
        val identity = NotificationDeepLinkIds.allocateIdentity(eventId) {
            NotificationPrefs.allocateNotificationPostingId(ctx)
        }
        val replayToken = NotificationDeepLinkIds.buildReplayToken(
            postingId = identity.postingId,
            effectiveEventId = identity.effectiveEventId,
            nonce = UUID.randomUUID().toString()
        )
        val hmacKey = NotificationPrefs.getOrCreateDeepLinkHmacKey(ctx)
        val macHex = NotificationIntentSigner.sign(
            keyBytes = hmacKey,
            action = ACTION_OPEN_NOTIFICATION_DEEPLINK,
            eventId = identity.effectiveEventId,
            replayToken = replayToken,
            canonicalTarget = safeIntentTarget
        )

        val openIntent = Intent(ctx, MainActivity::class.java).apply {
            action = ACTION_OPEN_NOTIFICATION_DEEPLINK
            data = Uri.parse(identity.eventUri)
            putExtra(EXTRA_NOTIFICATION_TARGET, safeIntentTarget)
            putExtra(EXTRA_NOTIFICATION_EVENT_ID, identity.effectiveEventId)
            putExtra(EXTRA_NOTIFICATION_TOKEN, replayToken)
            putExtra(EXTRA_NOTIFICATION_MAC, macHex)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }

        val pi = PendingIntent.getActivity(
            ctx,
            identity.requestCode,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(ctx, CHANNEL_SHARES)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title.ifBlank { "Orange Hub 新分享" })
            .setContentText(body.ifBlank { "点击查看详情" })
            .setStyle(NotificationCompat.BigTextStyle().bigText(body.ifBlank { "点击查看详情" }))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()

        try {
            NotificationManagerCompat.from(ctx).notify(identity.notificationTag, identity.notificationId, notification)
        } catch (_: SecurityException) {
        }
    }

    fun syncSchedule(ctx: Context) {
        ensureChannels(ctx)
        val enabled = NotificationPrefs.isEnabled(ctx)
        val registered = NotificationPrefs.isRegistered(ctx)
        val hasPerm = hasNotificationPermission(ctx)
        val wm = WorkManager.getInstance(ctx)

        if (enabled && registered && hasPerm) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val periodic = PeriodicWorkRequestBuilder<NotificationPollWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(
                PERIODIC_POLL_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                periodic
            )

            if (NotificationPrefs.isInstantMode(ctx)) {
                try {
                    ContextCompat.startForegroundService(
                        ctx,
                        Intent(ctx, NotificationPushService::class.java)
                    )
                } catch (e: Exception) {
                    NotificationPrefs.setServiceState(ctx, false, e.message ?: "无法启动即时通知服务")
                }
            } else {
                stopPushService(ctx)
            }
        } else {
            wm.cancelUniqueWork(PERIODIC_POLL_NAME)
            wm.cancelUniqueWork(ONETIME_POLL_NAME)
            stopPushService(ctx)
        }
        broadcastStatus(ctx)
    }

    /**
     * Upgrade-safe WorkManager migration after namespace/package relocation.
     * Replaces both periodic and one-time notification poll workers under the current Worker class
     * without clearing user preferences, tokens, or HMAC keys.
     */
    fun migrateWorkAfterUpgrade(ctx: Context) {
        ensureChannels(ctx)
        val enabled = NotificationPrefs.isEnabled(ctx)
        val registered = NotificationPrefs.isRegistered(ctx)
        val hasPerm = hasNotificationPermission(ctx)
        val wm = WorkManager.getInstance(ctx)

        wm.cancelUniqueWork(ONETIME_POLL_NAME)
        if (enabled && registered && hasPerm) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val periodic = PeriodicWorkRequestBuilder<NotificationPollWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(
                PERIODIC_POLL_NAME,
                ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE,
                periodic
            )
            pollNow(ctx)
            if (NotificationPrefs.isInstantMode(ctx)) {
                try {
                    ContextCompat.startForegroundService(
                        ctx,
                        Intent(ctx, NotificationPushService::class.java)
                    )
                } catch (e: Exception) {
                    NotificationPrefs.setServiceState(ctx, false, e.message ?: "无法启动即时通知服务")
                }
            } else {
                stopPushService(ctx)
            }
        } else {
            wm.cancelUniqueWork(PERIODIC_POLL_NAME)
            stopPushService(ctx)
        }
        broadcastStatus(ctx)
    }

    fun stopPushService(ctx: Context) {
        try {
            ctx.stopService(Intent(ctx, NotificationPushService::class.java))
        } catch (_: Exception) {
        }
        NotificationPrefs.setServiceState(ctx, false)
    }

    fun pollNow(ctx: Context): Boolean {
        if (!NotificationPrefs.isEnabled(ctx) || !NotificationPrefs.isRegistered(ctx)) return false
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val req = OneTimeWorkRequestBuilder<NotificationPollWorker>()
            .setConstraints(constraints)
            .build()
        WorkManager.getInstance(ctx).enqueueUniqueWork(
            ONETIME_POLL_NAME,
            ExistingWorkPolicy.REPLACE,
            req
        )
        return true
    }

    fun broadcastStatus(ctx: Context) {
        val intent = Intent(ACTION_STATUS_CHANGED).setPackage(ctx.packageName)
        ctx.sendBroadcast(intent)
    }
}
