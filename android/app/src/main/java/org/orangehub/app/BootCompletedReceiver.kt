package org.orangehub.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import java.util.concurrent.Executors

/**
 * Single durable, idempotent WorkManager migration entry shared by MY_PACKAGE_REPLACED and MainActivity.
 * Records the migrated versionCode synchronously ONLY after both notification and photo work migrations
 * complete without error, preventing duplicate runs across receiver + first launch.
 */
object WorkUpgradeMigration {
    private const val PREFS_NAME = "orangehub_upgrade_state"
    private const val KEY_MIGRATED_VERSION = "work_pkg_migrated_ver"
    private val executor = Executors.newSingleThreadExecutor()

    @Synchronized
    fun runIfNeeded(ctx: Context): Boolean {
        val appCtx = ctx.applicationContext
        val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs.getInt(KEY_MIGRATED_VERSION, 0) >= BuildConfig.VERSION_CODE) {
            return false
        }
        NotificationHelper.migrateWorkAfterUpgrade(appCtx)
        PhotoBackupWorker.migrateWorkAfterUpgrade(appCtx)
        prefs.edit().putInt(KEY_MIGRATED_VERSION, BuildConfig.VERSION_CODE).commit()
        return true
    }

    fun runIfNeededAsync(ctx: Context, onDone: (() -> Unit)? = null) {
        val appCtx = ctx.applicationContext
        executor.execute {
            try {
                runIfNeeded(appCtx)
            } catch (_: Exception) {
                // Leave marker unwritten so next launch/boot retries migration cleanly.
            } finally {
                onDone?.invoke()
            }
        }
    }
}

class BootCompletedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val act = intent?.action ?: return
        when (act) {
            Intent.ACTION_MY_PACKAGE_REPLACED -> {
                val pending = goAsync()
                WorkUpgradeMigration.runIfNeededAsync(context) {
                    pending.finish()
                }
            }
            Intent.ACTION_BOOT_COMPLETED -> {
                NotificationHelper.syncSchedule(context)
                PhotoBackupWorker.syncSchedule(context)
            }
        }
    }
}
