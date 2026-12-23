package org.orangehub.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * Orange Drop（瞬传）原生端的纯逻辑：服务端契约解析、发送目标分组、分享内容解析与 50 MB 校验、
 * 收件筛选与保存落盘规划。不依赖 Android 运行时，便于 JVM 单测。
 */
/** 对外展示名：系统分享菜单、底部面板标题与收件通知统一叫「小橘传书」；主 App 名称不变。 */
object DropBrand {
    const val NAME = "小橘传书"
    const val SHEET_TITLE = "$NAME · 发送到…"
}

object DropLimits {
    const val MAX_FILE_BYTES = 50L * 1024 * 1024
    const val MAX_TEXT_CHARS = 100_000

    /** 文字请求体的 JSON 转义后 UTF-8 字节预算：服务端 express.json 上限 256 KiB，留足信封余量。 */
    const val MAX_TEXT_JSON_BYTES = 200 * 1024
    const val MAX_ITEMS_PER_SHARE = 50
}

/**
 * 文字请求体的字节预算：服务端按 text.length 限 10 万个 UTF-16 单元，但 express.json 整个请求体只收 256 KiB；
 * 10 万个汉字 UTF-8 就有 300 KB，会被直接 413。这里按 org.json 实际转义规则估算字节，截断时不劈开代理对。
 */
object DropTextBudget {
    data class Fit(val text: String, val cutByChars: Boolean, val cutByBytes: Boolean) {
        val cut: Boolean get() = cutByChars || cutByBytes
    }

    /** 单个码点在 JSONObject.quote 之后的 UTF-8 字节数（与 org.json 的转义规则一致，'/' 按可能转义的 2 字节算）。 */
    private fun escapedBytes(cp: Int): Int = when {
        cp == 0x22 || cp == 0x5C || cp == 0x2F -> 2 // 双引号、反斜杠、斜杠
        cp == 0x08 || cp == 0x09 || cp == 0x0A || cp == 0x0C || cp == 0x0D -> 2 // b t n f r 的短转义
        cp < 0x20 -> 6
        cp < 0x80 -> 1
        cp in 0x80..0x9F || cp in 0x2000..0x20FF -> 6
        cp < 0x800 -> 2
        cp < 0x10000 -> 3
        else -> 4
    }

    fun jsonBytes(s: String): Int {
        var n = 0
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            n += escapedBytes(cp)
            i += Character.charCount(cp)
        }
        return n
    }

    /** 同时满足字符上限与字节预算的最长前缀（按码点前进，绝不留下半个代理对）。 */
    fun fit(s: String, maxChars: Int = DropLimits.MAX_TEXT_CHARS, maxBytes: Int = DropLimits.MAX_TEXT_JSON_BYTES): Fit {
        var bytes = 0
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            val w = Character.charCount(cp)
            if (i + w > maxChars) return Fit(s.substring(0, i), cutByChars = true, cutByBytes = false)
            val b = escapedBytes(cp)
            if (bytes + b > maxBytes) return Fit(s.substring(0, i), cutByChars = false, cutByBytes = true)
            bytes += b
            i += w
        }
        return Fit(s, cutByChars = false, cutByBytes = false)
    }

    fun overBudget(s: String): Boolean = jsonBytes(s) > DropLimits.MAX_TEXT_JSON_BYTES

    /** 「200 KB」这类给人看的上限说明。 */
    val BYTES_LABEL: String get() = "${DropLimits.MAX_TEXT_JSON_BYTES / 1024} KB"
}

data class DropDevice(
    val id: String,
    val name: String,
    val platform: String,
    val online: Boolean,
    val lastSeenAt: Long,
    val isThis: Boolean,
    val userId: String = "",
    val userName: String = ""
)

data class DropMember(val userId: String, val name: String, val devicesCount: Int)

/** GET /api/drop/devices → { me, currentDeviceId, myDevices, familyDevices, familyMembers } */
data class DropDirectory(
    val meId: String,
    val meName: String,
    val currentDeviceId: String?,
    val myDevices: List<DropDevice>,
    val familyDevices: List<DropDevice>,
    val familyMembers: List<DropMember>
) {
    companion object {
        private fun devices(arr: JSONArray?): List<DropDevice> {
            if (arr == null) return emptyList()
            val out = ArrayList<DropDevice>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id", "")
                if (id.isEmpty()) continue
                out.add(
                    DropDevice(
                        id = id,
                        name = o.optString("name", "").ifBlank { "未命名设备" },
                        platform = o.optString("platform", "other"),
                        online = o.optBoolean("online", false),
                        lastSeenAt = o.optLong("lastSeenAt", 0L),
                        isThis = o.optBoolean("isThis", false),
                        userId = o.optString("userId", ""),
                        userName = o.optString("userName", "")
                    )
                )
            }
            return out
        }

        fun parse(json: JSONObject): DropDirectory {
            val me = json.optJSONObject("me")
            val members = ArrayList<DropMember>()
            val arr = json.optJSONArray("familyMembers")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val uid = o.optString("userId", "")
                    if (uid.isEmpty()) continue
                    members.add(DropMember(uid, o.optString("name", "").ifBlank { "家人" }, o.optInt("devicesCount", 0)))
                }
            }
            val current = if (json.isNull("currentDeviceId")) null else json.optString("currentDeviceId", "").ifEmpty { null }
            return DropDirectory(
                meId = me?.optString("id", "") ?: "",
                meName = me?.optString("displayName", "") ?: "",
                currentDeviceId = current,
                myDevices = devices(json.optJSONArray("myDevices")),
                familyDevices = devices(json.optJSONArray("familyDevices")),
                familyMembers = members
            )
        }
    }
}

/** 发送目标：某台设备（toUserId + toDeviceId）或某位家人名下任意设备（只传 toUserId）。 */
sealed class DropTarget {
    abstract val userId: String
    abstract val key: String

    data class Device(override val userId: String, val deviceId: String) : DropTarget() {
        override val key: String get() = "device:$userId:$deviceId"
    }

    data class Person(override val userId: String) : DropTarget() {
        override val key: String get() = "user:$userId"
    }

    companion object {
        fun fromKey(raw: String?): DropTarget? {
            val parts = raw?.split(':') ?: return null
            return when {
                parts.size == 3 && parts[0] == "device" && parts[1].isNotEmpty() && parts[2].isNotEmpty() -> Device(parts[1], parts[2])
                parts.size == 2 && parts[0] == "user" && parts[1].isNotEmpty() -> Person(parts[1])
                else -> null
            }
        }
    }
}

data class DropTargetRow(
    val target: DropTarget,
    val title: String,
    val subtitle: String,
    val online: Boolean,
    val isPerson: Boolean,
    val isLast: Boolean
)

data class DropSection(val title: String, val rows: List<DropTargetRow>)

object DropTargetGrouping {
    const val SECTION_LAST = "上次发送"
    const val SECTION_MINE = "我的设备"
    const val SECTION_FAMILY_DEVICES = "家人设备"
    const val SECTION_FAMILY = "家人"

    private fun platformLabel(p: String): String = when (p) {
        "android" -> "Android"
        "iphone" -> "iPhone"
        "ipad" -> "iPad"
        "harmony" -> "鸿蒙"
        "windows" -> "Windows"
        "mac" -> "Mac"
        "linux" -> "Linux"
        else -> "设备"
    }

    private fun deviceSubtitle(d: DropDevice): String =
        if (d.online) "${platformLabel(d.platform)} · 在线" else platformLabel(d.platform)

    /**
     * 分组：「我的设备」（不含本机）、「家人设备」（某位家人的某台设备）、「家人」（发给该成员名下任意设备，无设备也可选）。
     * 记住的上次目标仍然存在时，复制一行置顶到「上次发送」；已失效的记忆被忽略，绝不静默改发给别的目标。
     */
    fun build(dir: DropDirectory, thisDeviceId: String?, lastKey: String?): List<DropSection> {
        val mine = dir.myDevices
            .filter { it.id != thisDeviceId && !it.isThis }
            .map { DropTargetRow(DropTarget.Device(dir.meId, it.id), it.name, deviceSubtitle(it), it.online, false, false) }
        val familyDevices = dir.familyDevices
            .filter { it.userId.isNotEmpty() }
            .map {
                DropTargetRow(
                    DropTarget.Device(it.userId, it.id),
                    "${it.userName.ifBlank { "家人" }} 的 ${it.name}",
                    deviceSubtitle(it),
                    it.online,
                    false,
                    false
                )
            }
        val people = dir.familyMembers.map {
            val sub = if (it.devicesCount > 0) "TA 的 ${it.devicesCount} 台设备都能收到" else "TA 还没有登记设备，登录 App 后即可收到"
            DropTargetRow(DropTarget.Person(it.userId), it.name, sub, false, true, false)
        }
        val all = mine + familyDevices + people
        val last = all.firstOrNull { it.target.key == lastKey }
        val sections = ArrayList<DropSection>(4)
        if (last != null) sections.add(DropSection(SECTION_LAST, listOf(last.copy(isLast = true))))
        if (mine.isNotEmpty()) sections.add(DropSection(SECTION_MINE, mine))
        if (familyDevices.isNotEmpty()) sections.add(DropSection(SECTION_FAMILY_DEVICES, familyDevices))
        if (people.isNotEmpty()) sections.add(DropSection(SECTION_FAMILY, people))
        return sections
    }
}

/** 从分享 Intent 抽出的原始内容（由 DropShareActivity 读取 Intent / ContentResolver 后填入）。 */
data class SharedStream(val uri: String, val displayName: String, val mimeType: String, val size: Long?)

data class ShareInput(
    val action: String?,
    val type: String?,
    val texts: List<String>,
    val subject: String?,
    val streams: List<SharedStream>
)

sealed class DropShareItem {
    data class Text(val text: String) : DropShareItem()
    data class File(val stream: SharedStream) : DropShareItem()
}

data class DropShareRejection(val name: String, val reason: String)

data class DropShareBatch(val items: List<DropShareItem>, val rejected: List<DropShareRejection>) {
    val fileCount: Int get() = items.count { it is DropShareItem.File }
    val textCount: Int get() = items.count { it is DropShareItem.Text }
    val knownBytes: Long get() = items.sumOf { if (it is DropShareItem.File) (it.stream.size ?: 0L) else 0L }
    val isEmpty: Boolean get() = items.isEmpty()
}

object DropShareParser {
    const val ACTION_SEND = "android.intent.action.SEND"
    const val ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE"

    /** 浏览器分享常见「标题 + 链接」：标题不重复时合成两行。 */
    private fun mergeSubject(subject: String?, text: String): String {
        val s = subject?.trim().orEmpty()
        val t = text.trim()
        if (s.isEmpty() || t.contains(s)) return t
        return if (t.isEmpty()) s else "$s\n$t"
    }

    fun parse(input: ShareInput): DropShareBatch {
        if (input.action != ACTION_SEND && input.action != ACTION_SEND_MULTIPLE) return DropShareBatch(emptyList(), emptyList())
        val items = ArrayList<DropShareItem>()
        val rejected = ArrayList<DropShareRejection>()
        val seen = HashSet<String>()
        for (s in input.streams) {
            if (s.uri.isBlank() || !seen.add(s.uri)) continue
            val size = s.size
            when {
                size != null && size > DropLimits.MAX_FILE_BYTES ->
                    rejected.add(DropShareRejection(s.displayName, "超过 50 MB"))
                size != null && size == 0L ->
                    rejected.add(DropShareRejection(s.displayName, "文件为空"))
                items.size >= DropLimits.MAX_ITEMS_PER_SHARE ->
                    rejected.add(DropShareRejection(s.displayName, "一次最多发送 ${DropLimits.MAX_ITEMS_PER_SHARE} 项"))
                else -> items.add(DropShareItem.File(s))
            }
        }
        val texts = input.texts.map { it.trim() }.filter { it.isNotEmpty() }
        val merged = if (texts.size == 1) listOf(mergeSubject(input.subject, texts[0])) else texts
        for (t in merged) {
            when {
                t.length > DropLimits.MAX_TEXT_CHARS -> rejected.add(DropShareRejection("文字", "超过 ${DropLimits.MAX_TEXT_CHARS} 字"))
                DropTextBudget.overBudget(t) -> rejected.add(DropShareRejection("文字", "超过 ${DropTextBudget.BYTES_LABEL}（服务器单次上限，约 6.8 万个汉字）"))
                items.size >= DropLimits.MAX_ITEMS_PER_SHARE -> rejected.add(DropShareRejection("文字", "一次最多发送 ${DropLimits.MAX_ITEMS_PER_SHARE} 项"))
                else -> items.add(DropShareItem.Text(t))
            }
        }
        return DropShareBatch(items, rejected)
    }

    fun summary(batch: DropShareBatch): String {
        val parts = ArrayList<String>(3)
        if (batch.fileCount > 0) parts.add("${batch.fileCount} 个文件")
        if (batch.textCount > 0) parts.add(if (batch.textCount == 1) "1 段文字" else "${batch.textCount} 段文字")
        if (batch.knownBytes > 0) parts.add(DropFormat.bytes(batch.knownBytes))
        return parts.joinToString(" · ")
    }
}

object DropFormat {
    fun bytes(n: Long): String = when {
        n < 1024 -> "$n B"
        n < 1024L * 1024 -> String.format(Locale.ROOT, "%.1f KB", n / 1024.0)
        n < 1024L * 1024 * 1024 -> String.format(Locale.ROOT, "%.1f MB", n / 1024.0 / 1024.0)
        else -> String.format(Locale.ROOT, "%.2f GB", n / 1024.0 / 1024.0 / 1024.0)
    }

    private val MODEL_NOISE = Regex("\\s+")

    /** 默认设备名：优先系统「设备名称」，否则「品牌 型号」（型号已含品牌时不重复）。 */
    fun friendlyDeviceName(systemName: String?, manufacturer: String?, model: String?): String {
        val sys = systemName?.replace(MODEL_NOISE, " ")?.trim().orEmpty()
        if (sys.isNotEmpty()) return sys.take(40)
        val brand = manufacturer?.trim().orEmpty().replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString() }
        val m = model?.replace(MODEL_NOISE, " ")?.trim().orEmpty()
        val name = when {
            m.isEmpty() -> brand
            brand.isEmpty() || m.lowercase(Locale.ROOT).startsWith(brand.lowercase(Locale.ROOT)) -> m
            else -> "$brand $m"
        }
        return name.ifBlank { "Android 手机" }.take(40)
    }
}

/** 收件条目（GET /api/drop/items 或 SSE drop 事件）。 */
data class DropIncoming(
    val id: String,
    val kind: String,
    val fromUserName: String,
    val fromDeviceId: String,
    val fromDeviceName: String,
    val outgoing: Boolean,
    val incoming: Boolean,
    val toThisDevice: Boolean,
    val text: String,
    val filename: String,
    val mimeType: String,
    val size: Long,
    val createdAt: Long,
    val expiresAt: Long
) {
    val isText: Boolean get() = kind == "text"
    val isImage: Boolean get() = kind == "image"

    companion object {
        private val ID_RE = Regex("^[a-f0-9]{32}$")

        fun parse(o: JSONObject): DropIncoming? {
            val id = o.optString("id", "")
            val kind = o.optString("kind", "")
            if (!ID_RE.matches(id) || kind !in setOf("text", "image", "file")) return null
            val from = o.optJSONObject("from")
            return DropIncoming(
                id = id,
                kind = kind,
                fromUserName = from?.optString("userName", "")?.ifBlank { "家人" } ?: "家人",
                fromDeviceId = from?.optString("deviceId", "") ?: "",
                fromDeviceName = from?.optString("deviceName", "") ?: "",
                outgoing = o.optBoolean("outgoing", false),
                incoming = o.optBoolean("incoming", false),
                toThisDevice = o.optBoolean("toThisDevice", false),
                text = o.optString("text", ""),
                filename = o.optString("filename", ""),
                mimeType = o.optString("mimeType", "application/octet-stream"),
                size = o.optLong("size", 0L),
                createdAt = o.optLong("createdAt", 0L),
                expiresAt = o.optLong("expiresAt", 0L)
            )
        }

        fun parseList(json: JSONObject): List<DropIncoming> {
            val arr = json.optJSONArray("items") ?: return emptyList()
            val out = ArrayList<DropIncoming>(arr.length())
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { parse(it) }?.let { out.add(it) }
            return out
        }
    }
}

object DropInboxFilter {
    /**
     * 该在本机弹通知的条目：发给本机（或发给本人任意设备）、未过期、未通知过，且不是本机自己发出的。
     * 按创建时间从旧到新返回，最多 limit 条（其余等下次同步）。
     */
    fun pick(items: List<DropIncoming>, thisDeviceId: String, alreadyNotified: Set<String>, now: Long, limit: Int = 10): List<DropIncoming> =
        items.asSequence()
            .filter { it.incoming && it.toThisDevice }
            .filter { !(it.outgoing && it.fromDeviceId == thisDeviceId) }
            .filter { it.expiresAt == 0L || it.expiresAt > now }
            .filter { it.id !in alreadyNotified }
            .sortedBy { it.createdAt }
            .take(limit)
            .toList()

    private val SINGLE_URL_RE = Regex("^https?://\\S+$", RegexOption.IGNORE_CASE)

    /** 整段文字就是一个 http(s) 链接时，通知额外给「打开」。 */
    fun singleLink(text: String): String? {
        val t = text.trim()
        return if (t.length <= 2048 && SINGLE_URL_RE.matches(t)) t else null
    }
}

/** 保存到系统公共目录 Download/OrangeHub/ 的落盘规划。 */
data class DropSavePlan(
    val subDir: String,
    val fileName: String,
    val mimeType: String,
    val isImage: Boolean,
    val usePublicDownloads: Boolean
) {
    /** 如实描述实际落盘位置：Android 8/9 无公共写权限时是应用专属目录，绝不预告成公共 Download。 */
    val locationLabel: String
        get() = if (usePublicDownloads) "Download/$subDir" else "本应用的下载目录（Android/data/…/files/Download/$subDir）"
}

object DropSavePlanner {
    const val SUB_DIR = "OrangeHub"
    private val UNSAFE = Regex("[\\\\/:*?\"<>|\\u0000-\\u001f\\u007f]")
    private val MIME_RE = Regex("^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$")

    fun safeFileName(raw: String, fallback: String): String {
        var s = raw.substringAfterLast('/').substringAfterLast('\\')
        s = s.replace(UNSAFE, "_").trim().trimStart('.', ' ').trimEnd('.', ' ')
        if (s.isEmpty()) s = fallback
        if (s.length > 120) {
            val dot = s.lastIndexOf('.')
            val ext = if (dot > 0 && s.length - dot <= 16) s.substring(dot) else ""
            s = s.take(120 - ext.length) + ext
        }
        return s
    }

    /**
     * Android 10+ 直接写入公共 Download/OrangeHub/（无需存储权限）；Android 8–9 仅在已有写存储权限时写公共目录，
     * 否则退回应用专属的 Download/OrangeHub/，保证一定能落盘。
     */
    fun plan(item: DropIncoming, sdkInt: Int, hasLegacyWritePermission: Boolean): DropSavePlan {
        val mime = item.mimeType.lowercase(Locale.ROOT).takeIf { MIME_RE.matches(it) } ?: "application/octet-stream"
        val fallback = "orange-drop-${item.id.take(8)}" + when (mime) {
            "image/png" -> ".png"
            "image/jpeg" -> ".jpg"
            "image/gif" -> ".gif"
            "image/webp" -> ".webp"
            else -> ".bin"
        }
        return DropSavePlan(
            subDir = SUB_DIR,
            fileName = safeFileName(item.filename, fallback),
            mimeType = mime,
            isImage = item.isImage && mime.startsWith("image/"),
            usePublicDownloads = sdkInt >= 29 || hasLegacyWritePermission
        )
    }
}

/** multipart/form-data 分段头：字段名固定、文件名转义（去掉引号与换行，非 ASCII 走 filename*）。 */
object DropMultipart {
    private val CRLF_RE = Regex("[\\r\\n\"\\\\]")

    fun asciiFallback(name: String): String {
        val cleaned = name.replace(CRLF_RE, "_")
        val ascii = cleaned.map { if (it.code in 0x20..0x7e) it else '_' }.joinToString("")
        return ascii.ifBlank { "upload" }
    }

    fun fieldPart(boundary: String, name: String, value: String): String =
        "--$boundary\r\nContent-Disposition: form-data; name=\"$name\"\r\n\r\n$value\r\n"

    fun filePartHeader(boundary: String, filename: String, mime: String): String {
        val encoded = java.net.URLEncoder.encode(filename, "UTF-8").replace("+", "%20")
        val safeMime = mime.replace(CRLF_RE, "").ifBlank { "application/octet-stream" }
        return "--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"${asciiFallback(filename)}\"; filename*=UTF-8''$encoded\r\n" +
            "Content-Type: $safeMime\r\n\r\n"
    }

    fun tail(boundary: String): String = "\r\n--$boundary--\r\n"
}

data class DropNotificationText(val title: String, val body: String) {
    companion object {
        /** 收件通知：标题固定为「小橘传书」，正文写明谁从哪台设备发来什么。 */
        fun of(item: DropIncoming, saveLocation: String = "Download/${DropSavePlanner.SUB_DIR}"): DropNotificationText {
            val from = if (item.fromDeviceName.isNotBlank()) "${item.fromUserName}（${item.fromDeviceName}）" else item.fromUserName
            val body = if (item.isText) {
                "${from}发来文字：${item.text.trim().take(1000)}"
            } else {
                val what = if (item.isImage) "图片" else "文件"
                val sep = if (saveLocation.firstOrNull()?.let { it.code < 0x80 } == true) " " else ""
                "${from}发来$what：${item.filename.ifBlank { what }} · ${DropFormat.bytes(item.size)} · 点按保存到$sep$saveLocation"
            }
            return DropNotificationText(DropBrand.NAME, body)
        }
    }
}

/** P1-1：只有通知真实发出（有权限且 notify 成功）才记为已通知；否则留待授权后的下一次同步补发。 */
object DropDelivery {
    fun deliver(
        item: DropIncoming,
        alreadyNotified: Set<String>,
        show: (DropIncoming) -> Boolean,
        markNotified: (String) -> Unit
    ): Boolean {
        if (item.id in alreadyNotified) return false
        val shown = try {
            show(item)
        } catch (_: Exception) {
            false
        }
        if (shown) markNotified(item.id)
        return shown
    }
}

/** P1-2：POST /api/drop/items 的 2xx 响应必须带回有效的服务端条目 id，空体 / 非 JSON / 缺 id 一律判发送失败。 */
object DropCreated {
    private val ID_RE = Regex("^[a-f0-9]{32}$")

    fun requireItemId(body: String): String {
        val id = try {
            JSONObject(body.trim()).optJSONObject("item")?.optString("id", "").orEmpty()
        } catch (_: Exception) {
            ""
        }
        if (!ID_RE.matches(id)) throw DropHttpException(502, "invalid_response", "服务器没有确认收到，请重试")
        return id
    }
}

/** P2-2：批量发送结果汇总；中途登录失效时如实写明其余未发的条数。 */
object DropSendSummary {
    fun message(title: String, sent: Int, failures: List<String>, notSentAfterAuthLoss: Int, appName: String = "Orange Hub"): String {
        if (notSentAfterAuthLoss > 0) {
            // failures 只含 401 之前非登录原因的失败，单独列出，不归成登录失效
            val parts = ArrayList<String>(3)
            if (sent > 0) parts.add("已发送 $sent 项")
            if (failures.isNotEmpty()) parts.add("失败 ${failures.size} 项：" + failures.joinToString("；"))
            if (parts.isEmpty()) return "登录已失效，$notSentAfterAuthLoss 项均未发出，请打开 $appName 重新登录"
            return parts.joinToString("，") + "，其余 $notSentAfterAuthLoss 项因登录失效未发，请打开 $appName 重新登录"
        }
        return when {
            failures.isEmpty() -> "已发送 $sent 项到「$title」"
            sent == 0 -> "发送失败：" + failures.joinToString("；")
            else -> "已发送 $sent 项，${failures.size} 项失败：" + failures.joinToString("；")
        }
    }
}
