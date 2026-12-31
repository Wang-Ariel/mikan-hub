package org.orangehub.app

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.widget.Toast

/**
 * 「小橘传书」传文件夹：桌面 / 侧屏快捷方式「传文件夹」打开系统目录选择器（ACTION_OPEN_DOCUMENT_TREE），
 * 选好后在后台把整个文件夹（保留目录结构、过滤系统垃圾文件）安全打包成「文件夹名.zip」（≤ 50 MB），
 * 再复用分享入口的面板选设备一键发送。只拿本次的临时读权限，不持久化目录授权；临时包随面板关闭删除。
 */
class DropFolderActivity : DropShareActivity() {

    private var pickerLaunched = false

    override fun onCreate(savedInstanceState: Bundle?) {
        pickerLaunched = savedInstanceState?.getBoolean(STATE_PICKER_LAUNCHED, false) == true
        super.onCreate(savedInstanceState)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_PICKER_LAUNCHED, pickerLaunched)
    }

    override fun onSheetReady() {
        sheet.setSummary("传文件夹")
        sheet.showLoading("请选择要发送的文件夹…")
        // 旋转屏幕等重建时选择器已经在前面，不重复打开
        if (pickerLaunched) return
        pickerLaunched = true
        val pick = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(pick, REQUEST_PICK_FOLDER)
        } catch (_: Exception) {
            Toast.makeText(this, "这台设备没有可用的文件夹选择器", Toast.LENGTH_LONG).show()
            finish()
        }
    }

    @Deprecated("Activity result for the system folder picker")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_PICK_FOLDER) return
        val tree = data?.data
        if (resultCode != RESULT_OK || tree == null) {
            finish()
            return
        }
        val source = SafFolderSource.forTree(contentResolver, tree)
        if (source == null) {
            sheet.showFailure("无法读取这个文件夹，请重新选择")
            return
        }
        packFolders(listOf(FolderJob(null) { source })) { outcomes ->
            startWithPacked(ShareInput(DropShareParser.ACTION_SEND_MULTIPLE, null, emptyList(), null, emptyList()), outcomes)
        }
    }

    companion object {
        const val ACTION_DROP_FOLDER = "org.orangehub.app.action.DROP_FOLDER"
        private const val REQUEST_PICK_FOLDER = 4107
        private const val STATE_PICKER_LAUNCHED = "drop_folder_picker_launched"

        fun intent(ctx: Context): Intent = Intent(ctx, DropFolderActivity::class.java).setAction(ACTION_DROP_FOLDER)
    }
}
