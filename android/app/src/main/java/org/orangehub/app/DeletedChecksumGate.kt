package org.orangehub.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * 删除防回传：上传查重前按本人删除黑名单（服务端 deleted_checksums）过滤本地照片。
 * 纯逻辑便于 JVM 单测；网络请求、取消与告警由 PhotoBackupWorker 负责。
 */
object DeletedChecksumGate {
    const val CHECK_PATH = "/api/family/photos/deleted-checksums/check"
    const val MAX_BATCH = 500

    private val SHA1_HEX = Regex("^[0-9a-f]{40}$")

    sealed class BatchResult {
        data class Ok(val deleted: Set<String>) : BatchResult()
        data class Degraded(val reason: String) : BatchResult()
    }

    fun normalizeSha1(raw: String?): String? {
        val s = raw?.trim()?.lowercase(Locale.ROOT) ?: return null
        return if (SHA1_HEX.matches(s)) s else null
    }

    /** 规范化、去重并按服务端单次上限分批。 */
    fun batches(checksums: Collection<String>, maxBatch: Int = MAX_BATCH): List<List<String>> {
        val unique = LinkedHashSet<String>()
        for (c in checksums) normalizeSha1(c)?.let { unique.add(it) }
        return unique.toList().chunked(maxBatch.coerceIn(1, MAX_BATCH))
    }

    fun buildPayload(batch: List<String>): ByteArray =
        JSONObject().put("checksums", JSONArray(batch)).toString().toByteArray(Charsets.UTF_8)

    /** 只接受本批请求过的指纹；结构异常返回 null。 */
    fun parseDeletedResponse(body: String, requested: Collection<String>): Set<String>? {
        val obj = try {
            JSONObject(body)
        } catch (_: Exception) {
            return null
        }
        if (!obj.optBoolean("ok", false)) return null
        val arr = obj.optJSONArray("deleted") ?: return null
        val allowed = requested.toHashSet()
        val out = HashSet<String>()
        for (i in 0 until arr.length()) {
            val c = normalizeSha1(arr.optString(i)) ?: continue
            if (allowed.contains(c)) out.add(c)
        }
        return out
    }

    /**
     * 任何非 200 或格式异常都按降级处理：本次不跳过任何照片（不阻塞新图备份），由调用方记录原因。
     * 黑名单服务的 401/403 不代表云相册授权失效，绝不据此停止备份或撤销凭证。
     */
    fun interpret(statusCode: Int, body: String, requested: Collection<String>): BatchResult {
        if (statusCode != 200) {
            val reason = when (statusCode) {
                401, 403 -> "身份校验未通过 HTTP $statusCode"
                404 -> "服务端暂不支持删除记录查询"
                else -> "HTTP $statusCode"
            }
            return BatchResult.Degraded(reason)
        }
        val deleted = parseDeletedResponse(body, requested) ?: return BatchResult.Degraded("响应格式异常")
        return BatchResult.Ok(deleted)
    }

    /** 按指纹拆分为（命中黑名单，其余）。 */
    fun <T> partition(items: List<T>, deleted: Set<String>, sha1Of: (T) -> String): Pair<List<T>, List<T>> =
        items.partition { item -> normalizeSha1(sha1Of(item))?.let { deleted.contains(it) } == true }
}
