package org.orangehub.app

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import androidx.annotation.RequiresApi

/**
 * 下拉快捷开关「小橘传书」：点一下把剪贴板发到家里的设备。
 *
 * TileService 在后台运行，不能直接读剪贴板（Android 10+ 只给拥有焦点的前台应用），所以点按后只负责收起下拉面板并
 * 拉起透明的 DropClipActivity，由它在拿到窗口焦点后读取并让用户确认。Android 14（API 34）起必须用
 * startActivityAndCollapse(PendingIntent)，旧的 Intent 版本在 targetSdk 34+ 上会抛异常；更早的系统沿用 Intent 版本。
 */
class DropClipTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        val tile = qsTile ?: return
        tile.state = Tile.STATE_INACTIVE
        tile.label = getString(R.string.drop_tile_label)
        tile.contentDescription = getString(R.string.drop_tile_description)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) tile.subtitle = getString(R.string.drop_tile_subtitle)
        tile.updateTile()
    }

    override fun onClick() {
        super.onClick()
        // 锁屏时先让用户解锁，避免在锁屏上展示剪贴板内容
        if (isLocked) unlockAndRun { launchClipSheet() } else launchClipSheet()
    }

    private fun launchClipSheet() {
        val intent = DropClipActivity.clipboardIntent(this).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= DropTileLaunch.PENDING_INTENT_MIN_SDK) launchWithPendingIntent(intent) else launchLegacy(intent)
    }

    @RequiresApi(DropTileLaunch.PENDING_INTENT_MIN_SDK)
    private fun launchWithPendingIntent(intent: Intent) {
        val pi = PendingIntent.getActivity(this, REQUEST_CLIPBOARD, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        startActivityAndCollapse(pi)
    }

    // 只在 API < 34 调用：这些系统没有 PendingIntent 版本，Intent 版本是唯一可用的方式
    @Suppress("DEPRECATION")
    @SuppressLint("StartActivityAndCollapseDeprecated")
    private fun launchLegacy(intent: Intent) {
        startActivityAndCollapse(intent)
    }

    private companion object {
        const val REQUEST_CLIPBOARD = 0x0C11
    }
}
