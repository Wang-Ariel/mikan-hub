package org.orangehub.app

import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException

/**
 * 瞬传面板（分享菜单与剪贴板 / 选字入口共用）的网络流程，不依赖 Android 运行时，便于用假网关做 JVM 单测：
 *  - 加载设备列表只读（GET），绝不登记设备；被其他设备移除的本机只有在用户点了发送目标后才重新登记。
 *  - 「上次发送」只在至少一项真正送达后才记下，失败的目标不会变成下次的一键直发。
 *  - 失败分成可重试（网络、超时、5xx、429）与确定性失败（413 等 4xx），后者不再诱导原样重试。
 */
interface DropGateway {
    fun hasSession(): Boolean
    fun localDeviceId(): String
    fun isRemovedRemotely(): Boolean
    fun ensureRegistered(force: Boolean): String
    fun directory(deviceId: String): DropDirectory
    fun lastTargetKey(): String?
    fun saveLastTarget(key: String)
    fun sendText(fromDeviceId: String, target: DropTarget, text: String)
    fun sendFile(fromDeviceId: String, target: DropTarget, stream: SharedStream, onProgress: (Long) -> Unit)
}

sealed class DropLoadResult {
    data class Ready(val sections: List<DropSection>) : DropLoadResult()
    object LoginRequired : DropLoadResult()
    data class Failed(val message: String) : DropLoadResult()
}

data class DropSendOutcome(
    val sent: Int,
    val failures: List<String>,
    val notSentAfterAuthLoss: Int,
    /** 至少有一项失败原因是暂时性的（值得原样重试）。 */
    val retryable: Boolean
)

object DropRetryPolicy {
    /** status 为 null 表示网络 / IO 异常。 */
    fun isRetryable(status: Int?): Boolean = when {
        status == null -> true
        status == 408 || status == 429 -> true
        status >= 500 -> true
        else -> false
    }

    /** 失败原因：413 写明是内容超过服务器单次上限，不笼统说「发送失败」。 */
    fun describe(status: Int?, message: String?): String = when (status) {
        413 -> "超过服务器单次上限" +
            (message?.takeIf { it.isNotBlank() && !it.startsWith("服务器返回") }?.let { "：$it" } ?: "") +
            "，原样重发也不会成功"
        null -> message?.takeIf { it.isNotBlank() } ?: "网络不可用"
        else -> message?.takeIf { it.isNotBlank() } ?: "服务器返回 $status"
    }
}

object DropIo {
    /** 线程池已关闭（Activity 已销毁）时不再提交，也不抛 RejectedExecutionException。 */
    fun submit(executor: ExecutorService, task: () -> Unit): Boolean {
        if (executor.isShutdown) return false
        return try {
            executor.execute(task)
            true
        } catch (_: RejectedExecutionException) {
            false
        }
    }
}

object DropSendFlow {
    /** 只读加载：用本地设备 id 拉目录，不 POST 任何登记请求。 */
    fun loadTargets(gw: DropGateway): DropLoadResult {
        return try {
            if (!gw.hasSession()) return DropLoadResult.LoginRequired
            val deviceId = gw.localDeviceId()
            val dir = gw.directory(deviceId)
            DropLoadResult.Ready(DropTargetGrouping.build(dir, deviceId, gw.lastTargetKey()))
        } catch (e: DropHttpException) {
            if (e.status == 401) DropLoadResult.LoginRequired else DropLoadResult.Failed(e.message ?: "加载失败")
        } catch (_: Exception) {
            DropLoadResult.Failed("网络不可用，请稍后重试")
        }
    }

    /**
     * 用户已点了发送目标：先登记本机（被远程移除过则强制重新登记），再逐项发送。
     * onItem(idx, label) 在每项开始时回调；onProgress(idx, label, fraction, percent) 在文件上传中回调。
     * maskLabels 为 true（敏感剪贴板）时进度与失败提示不写文件名。
     */
    fun send(
        gw: DropGateway,
        row: DropTargetRow,
        items: List<DropShareItem>,
        maskLabels: Boolean = false,
        onItem: (Int, String) -> Unit = { _, _ -> },
        onProgress: (Int, String, Float, Int) -> Unit = { _, _, _, _ -> }
    ): DropSendOutcome {
        val total = items.size
        val from = try {
            gw.ensureRegistered(force = gw.isRemovedRemotely())
        } catch (e: DropHttpException) {
            if (e.status == 401) return DropSendOutcome(0, emptyList(), total, retryable = false)
            return DropSendOutcome(0, listOf("登记本机失败（${DropRetryPolicy.describe(e.status, e.message)}）"), 0, DropRetryPolicy.isRetryable(e.status))
        } catch (e: Exception) {
            return DropSendOutcome(0, listOf("登记本机失败（${DropRetryPolicy.describe(null, e.message)}）"), 0, retryable = true)
        }
        var ok = 0
        var notSentAfterAuthLoss = 0
        var retryable = false
        val failures = ArrayList<String>()
        for ((idx, item) in items.withIndex()) {
            val label = when (item) {
                is DropShareItem.Text -> "文字"
                is DropShareItem.File -> if (maskLabels) "文件 ${idx + 1}" else item.stream.displayName
            }
            onItem(idx, label)
            try {
                when (item) {
                    is DropShareItem.Text -> gw.sendText(from, row.target, item.text)
                    is DropShareItem.File -> {
                        val size = item.stream.size
                        var lastPct = -1
                        gw.sendFile(from, row.target, item.stream) { sentBytes ->
                            val frac = if (size != null && size > 0) (sentBytes.toFloat() / size).coerceIn(0f, 1f) else 0f
                            val pct = (frac * 100).toInt()
                            if (pct != lastPct) {
                                lastPct = pct
                                onProgress(idx, label, frac, pct)
                            }
                        }
                    }
                }
                ok++
            } catch (e: DropHttpException) {
                if (e.status == 401) {
                    // 登录失效：本项与其余条目不再尝试，如实计入「因登录失效未发」（不混入先前的其他失败）
                    notSentAfterAuthLoss = total - idx
                    break
                }
                failures.add("$label（${DropRetryPolicy.describe(e.status, e.message)}）")
                if (DropRetryPolicy.isRetryable(e.status)) retryable = true
            } catch (e: Exception) {
                failures.add("$label（${DropRetryPolicy.describe(null, e.message ?: "发送失败")}）")
                retryable = true
            }
        }
        if (ok > 0) gw.saveLastTarget(row.target.key)
        return DropSendOutcome(ok, failures, notSentAfterAuthLoss, retryable)
    }
}
