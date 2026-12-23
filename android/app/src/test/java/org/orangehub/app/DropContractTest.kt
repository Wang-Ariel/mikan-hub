package org.orangehub.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 瞬传原生端纯逻辑：分享 Intent 解析、50 MB 边界、目标分组与记忆、收件筛选、保存落盘与 multipart 头。 */
class DropContractTest {

    private val mb = 1024L * 1024

    private fun stream(n: Int, size: Long? = 1024, name: String = "f$n.jpg", mime: String = "image/jpeg") =
        SharedStream("content://media/external/images/$n", name, mime, size)

    private fun share(action: String = DropShareParser.ACTION_SEND, texts: List<String> = emptyList(), subject: String? = null, streams: List<SharedStream> = emptyList()) =
        DropShareParser.parse(ShareInput(action, "*/*", texts, subject, streams))

    // ---------- 分享 Intent 解析 ----------

    @Test
    fun plainTextShareBecomesOneTextItem() {
        val b = share(texts = listOf("  你好，瞬传  "))
        assertEquals(listOf(DropShareItem.Text("你好，瞬传")), b.items)
        assertTrue(b.rejected.isEmpty())
        assertEquals("1 段文字", DropShareParser.summary(b))
    }

    @Test
    fun browserTitlePlusLinkIsMergedButNotDuplicated() {
        assertEquals(listOf(DropShareItem.Text("示例页面\nhttps://example.com/a")), share(texts = listOf("https://example.com/a"), subject = "示例页面").items)
        assertEquals(listOf(DropShareItem.Text("示例页面 https://example.com/a")), share(texts = listOf("示例页面 https://example.com/a"), subject = "示例页面").items)
        assertEquals(listOf(DropShareItem.Text("https://example.com/a")), share(texts = listOf("https://example.com/a"), subject = "  ").items)
    }

    @Test
    fun imageWithCaptionSendsBothFileAndText() {
        val b = share(texts = listOf("看看这张"), streams = listOf(stream(1, size = 2 * mb)))
        assertEquals(2, b.items.size)
        assertTrue(b.items[0] is DropShareItem.File)
        assertEquals(DropShareItem.Text("看看这张"), b.items[1])
        assertEquals("1 个文件 · 1 段文字 · 2.0 MB", DropShareParser.summary(b))
    }

    @Test
    fun sendMultipleKeepsOrderAndDeduplicatesUris() {
        val s1 = stream(1)
        val b = share(action = DropShareParser.ACTION_SEND_MULTIPLE, streams = listOf(s1, stream(2), s1, stream(3)))
        assertEquals(listOf("f1.jpg", "f2.jpg", "f3.jpg"), b.items.map { (it as DropShareItem.File).stream.displayName })
        assertEquals(3, b.fileCount)
    }

    @Test
    fun fiftyMegabyteBoundaryIsInclusive() {
        val b = share(
            action = DropShareParser.ACTION_SEND_MULTIPLE,
            streams = listOf(
                stream(1, size = 50 * mb, name = "exact.bin"),
                stream(2, size = 50 * mb + 1, name = "over.bin"),
                stream(3, size = null, name = "unknown.bin"),
                stream(4, size = 0, name = "empty.bin")
            )
        )
        assertEquals(listOf("exact.bin", "unknown.bin"), b.items.map { (it as DropShareItem.File).stream.displayName })
        assertEquals(listOf(DropShareRejection("over.bin", "超过 50 MB"), DropShareRejection("empty.bin", "文件为空")), b.rejected)
        assertEquals(50 * mb, b.knownBytes)
    }

    @Test
    fun itemCountAndTextLengthAreCapped() {
        val many = (1..DropLimits.MAX_ITEMS_PER_SHARE + 2).map { stream(it) }
        val b = share(action = DropShareParser.ACTION_SEND_MULTIPLE, streams = many, texts = listOf("附言"))
        assertEquals(DropLimits.MAX_ITEMS_PER_SHARE, b.items.size)
        assertEquals(3, b.rejected.size)
        val long = share(texts = listOf("字".repeat(DropLimits.MAX_TEXT_CHARS + 1)))
        assertTrue(long.isEmpty)
        assertEquals("文字", long.rejected.single().name)
        assertEquals(1, share(texts = listOf("x".repeat(DropLimits.MAX_TEXT_CHARS))).items.size)
        // 10 万个汉字 UTF-8 约 300 KB，会被服务端 256 KiB 的 JSON 上限 413：发之前就明确拒绝
        assertTrue(share(texts = listOf("字".repeat(DropLimits.MAX_TEXT_CHARS))).isEmpty)
    }

    @Test
    fun nonShareActionsAndBlankContentAreIgnored() {
        assertTrue(share(action = "android.intent.action.VIEW", texts = listOf("x")).isEmpty)
        assertTrue(share(texts = listOf("   ", "")).isEmpty)
        assertTrue(share(streams = listOf(SharedStream(" ", "x", "image/png", 1))).isEmpty)
    }

    // ---------- 设备列表与目标分组 ----------

    private fun directory(): DropDirectory = DropDirectory.parse(
        JSONObject()
            .put("me", JSONObject().put("id", "u-me").put("displayName", "我"))
            .put("currentDeviceId", "and-this-phone-0001")
            .put(
                "myDevices", JSONArray()
                    .put(JSONObject().put("id", "and-this-phone-0001").put("name", "本机").put("platform", "android").put("online", true).put("isThis", true))
                    .put(JSONObject().put("id", "win-study-pc-0001").put("name", "书房电脑").put("platform", "windows").put("online", true))
            )
            .put(
                "familyDevices", JSONArray()
                    .put(JSONObject().put("id", "ios-mom-phone-0001").put("name", "iPhone").put("platform", "iphone").put("userId", "u-mom").put("userName", "妈妈"))
            )
            .put(
                "familyMembers", JSONArray()
                    .put(JSONObject().put("userId", "u-mom").put("name", "妈妈").put("devicesCount", 1))
                    .put(JSONObject().put("userId", "u-grandpa").put("name", "爷爷").put("devicesCount", 0))
            )
    )

    @Test
    fun directoryParsesServerContract() {
        val d = directory()
        assertEquals("u-me", d.meId)
        assertEquals("and-this-phone-0001", d.currentDeviceId)
        assertEquals(2, d.myDevices.size)
        assertEquals("妈妈", d.familyDevices.single().userName)
        assertEquals(listOf(1, 0), d.familyMembers.map { it.devicesCount })
        val none = DropDirectory.parse(JSONObject().put("currentDeviceId", JSONObject.NULL))
        assertNull(none.currentDeviceId)
        assertTrue(none.myDevices.isEmpty() && none.familyDevices.isEmpty() && none.familyMembers.isEmpty())
    }

    @Test
    fun groupingShowsMineFamilyDevicesAndPeopleWithoutThisDevice() {
        val sections = DropTargetGrouping.build(directory(), "and-this-phone-0001", null)
        assertEquals(listOf(DropTargetGrouping.SECTION_MINE, DropTargetGrouping.SECTION_FAMILY_DEVICES, DropTargetGrouping.SECTION_FAMILY), sections.map { it.title })
        val mine = sections[0].rows
        assertEquals(listOf("书房电脑"), mine.map { it.title })
        assertEquals(DropTarget.Device("u-me", "win-study-pc-0001"), mine[0].target)
        assertEquals("Windows · 在线", mine[0].subtitle)
        val fam = sections[1].rows.single()
        assertEquals("妈妈 的 iPhone", fam.title)
        assertEquals(DropTarget.Device("u-mom", "ios-mom-phone-0001"), fam.target)
        val people = sections[2].rows
        assertEquals(listOf(DropTarget.Person("u-mom"), DropTarget.Person("u-grandpa")), people.map { it.target })
        assertTrue(people.all { it.isPerson })
        assertEquals("TA 还没有登记设备，登录 App 后即可收到", people[1].subtitle)
    }

    @Test
    fun rememberedTargetIsPinnedOnTopOnlyWhileItStillExists() {
        val withLast = DropTargetGrouping.build(directory(), "and-this-phone-0001", "user:u-grandpa")
        assertEquals(DropTargetGrouping.SECTION_LAST, withLast[0].title)
        val last = withLast[0].rows.single()
        assertTrue(last.isLast)
        assertEquals(DropTarget.Person("u-grandpa"), last.target)
        // 已失效（或指向本机）的记忆被忽略，绝不改发给别的目标
        for (stale in listOf("device:u-me:gone-device-0001", "device:u-me:and-this-phone-0001", "user:u-nobody", "garbage", null)) {
            assertFalse(DropTargetGrouping.build(directory(), "and-this-phone-0001", stale).any { it.title == DropTargetGrouping.SECTION_LAST })
        }
    }

    @Test
    fun emptyDirectoryHasNoSections() {
        val d = DropDirectory("u-me", "我", "x", listOf(DropDevice("x", "本机", "android", true, 0, true)), emptyList(), emptyList())
        assertTrue(DropTargetGrouping.build(d, "x", null).isEmpty())
    }

    @Test
    fun targetKeysRoundTrip() {
        for (t in listOf(DropTarget.Device("u1", "dev-0000000000000001"), DropTarget.Person("u2"))) assertEquals(t, DropTarget.fromKey(t.key))
        for (bad in listOf("", "device:u1", "device::x", "user:", "user:a:b", "phone:u1")) assertNull(DropTarget.fromKey(bad))
    }

    // ---------- 收件筛选 ----------

    private fun incoming(id: Char, kind: String = "text", toThis: Boolean = true, incoming: Boolean = true, outgoing: Boolean = false, fromDevice: String = "win-1", createdAt: Long = 1000, expiresAt: Long = 10_000): DropIncoming =
        DropIncoming.parse(
            JSONObject().put("id", id.toString().repeat(32)).put("kind", kind)
                .put("from", JSONObject().put("userName", "妈妈").put("deviceId", fromDevice).put("deviceName", "iPhone"))
                .put("incoming", incoming).put("outgoing", outgoing).put("toThisDevice", toThis)
                .put("text", "hi").put("createdAt", createdAt).put("expiresAt", expiresAt)
        )!!

    @Test
    fun inboxPicksOnlyNewItemsForThisDeviceOldestFirst() {
        val items = listOf(
            incoming('a', createdAt = 3000),
            incoming('b', createdAt = 1000, kind = "image"),
            incoming('c', toThis = false),
            incoming('d', incoming = false, outgoing = true),
            incoming('e', outgoing = true, fromDevice = "and-me"),
            incoming('f', expiresAt = 4000),
            incoming('1', createdAt = 2000)
        )
        val picked = DropInboxFilter.pick(items, "and-me", setOf("1".repeat(32)), now = 5000)
        assertEquals(listOf("b".repeat(32), "a".repeat(32)), picked.map { it.id })
        assertEquals(1, DropInboxFilter.pick(items, "and-me", emptySet(), now = 5000, limit = 1).size)
        // 本人发给自己所有设备、但从别的设备发出 → 本机要提醒
        assertEquals(1, DropInboxFilter.pick(listOf(incoming('9', outgoing = true, fromDevice = "win-1")), "and-me", emptySet(), 5000).size)
    }

    @Test
    fun incomingParserRejectsMalformedItems() {
        assertNull(DropIncoming.parse(JSONObject().put("id", "../../x").put("kind", "text")))
        assertNull(DropIncoming.parse(JSONObject().put("id", "a".repeat(32)).put("kind", "script")))
        assertEquals(2, DropIncoming.parseList(JSONObject().put("items", JSONArray().put(JSONObject()).put(incomingJson('a')).put(incomingJson('b')))).size)
    }

    private fun incomingJson(id: Char) = JSONObject().put("id", id.toString().repeat(32)).put("kind", "file")

    @Test
    fun singleLinkDetection() {
        assertEquals("https://example.com/a?b=1", DropInboxFilter.singleLink("  https://example.com/a?b=1 \n"))
        assertNull(DropInboxFilter.singleLink("看这个 https://example.com"))
        assertNull(DropInboxFilter.singleLink("javascript:alert(1)"))
        assertNull(DropInboxFilter.singleLink("https://example.com/" + "a".repeat(3000)))
    }

    // ---------- 保存落盘 ----------

    private fun fileItem(name: String, mime: String = "application/pdf", kind: String = "file") = DropIncoming.parse(
        JSONObject().put("id", "abcdef0123456789abcdef0123456789").put("kind", kind).put("filename", name).put("mimeType", mime).put("size", 10)
    )!!

    @Test
    fun savePlanTargetsPublicDownloadsOrangeHub() {
        val p = DropSavePlanner.plan(fileItem("家庭 账单.pdf"), sdkInt = 34, hasLegacyWritePermission = false)
        assertEquals(DropSavePlan("OrangeHub", "家庭 账单.pdf", "application/pdf", isImage = false, usePublicDownloads = true), p)
        val img = DropSavePlanner.plan(fileItem("截图.png", "image/png", "image"), sdkInt = 30, hasLegacyWritePermission = false)
        assertTrue(img.isImage && img.usePublicDownloads)
        assertFalse("SVG 声明为 file 时不按图片入库", DropSavePlanner.plan(fileItem("a.svg", "image/svg+xml"), 34, false).isImage)
    }

    @Test
    fun legacyAndroidFallsBackToAppDirWithoutPermission() {
        assertFalse(DropSavePlanner.plan(fileItem("a.pdf"), sdkInt = 28, hasLegacyWritePermission = false).usePublicDownloads)
        assertTrue(DropSavePlanner.plan(fileItem("a.pdf"), sdkInt = 28, hasLegacyWritePermission = true).usePublicDownloads)
        assertTrue(DropSavePlanner.plan(fileItem("a.pdf"), sdkInt = 29, hasLegacyWritePermission = false).usePublicDownloads)
    }

    @Test
    fun saveFileNamesCannotEscapeTheFolder() {
        for ((raw, expected) in listOf(
            "../../etc/passwd" to "passwd",
            "..\\..\\windows\\evil.txt" to "evil.txt",
            "a:b*c?.txt" to "a_b_c_.txt",
            "...hidden" to "hidden",
            "  " to "orange-drop-abcdef01.png",
            "x\u0000y.txt" to "x_y.txt"
        )) {
            assertEquals(raw, expected, DropSavePlanner.plan(fileItem(raw, "image/png", "image"), 34, false).fileName)
        }
        val long = DropSavePlanner.plan(fileItem("长".repeat(200) + ".jpeg", "image/jpeg", "image"), 34, false).fileName
        assertEquals(120, long.length)
        assertTrue(long.endsWith(".jpeg"))
        assertEquals("application/octet-stream", DropSavePlanner.plan(fileItem("a", "bad mime\r\n"), 34, false).mimeType)
    }

    // ---------- multipart 与格式 ----------

    @Test
    fun multipartHeadersEscapeFilenames() {
        val h = DropMultipart.filePartHeader("BOUND", "截图 \"1\"\r\nX-Evil: 1.png", "image/png\r\nX: y")
        assertTrue(h.startsWith("--BOUND\r\nContent-Disposition: form-data; name=\"file\"; filename=\""))
        assertFalse(h.contains("\r\nX-Evil"))
        assertFalse(h.contains("\r\nX: y"))
        assertTrue(h.contains("filename*=UTF-8''%E6%88%AA%E5%9B%BE%20%221%22%0D%0AX-Evil%3A%201.png"))
        assertTrue(h.endsWith("Content-Type: image/pngX: y\r\n\r\n"))
        assertEquals("--B\r\nContent-Disposition: form-data; name=\"toUserId\"\r\n\r\nu1\r\n", DropMultipart.fieldPart("B", "toUserId", "u1"))
        assertEquals("\r\n--B--\r\n", DropMultipart.tail("B"))
        assertEquals("upload", DropMultipart.asciiFallback(""))
    }

    @Test
    fun brandAndNotificationTextUseXiaojuChuanshu() {
        assertEquals("小橘传书", DropBrand.NAME)
        assertEquals("小橘传书 · 发送到…", DropBrand.SHEET_TITLE)
        val t = DropNotificationText.of(incoming('a'))
        assertEquals("小橘传书", t.title)
        assertEquals("妈妈（iPhone）发来文字：hi", t.body)
        val f = DropNotificationText.of(fileItem("家庭 账单.pdf"))
        assertEquals("小橘传书", f.title)
        assertEquals("家人发来文件：家庭 账单.pdf · 10 B · 点按保存到 Download/OrangeHub", f.body)
        val img = DropNotificationText.of(fileItem("", "image/png", "image"))
        assertTrue(img.body.startsWith("家人发来图片：图片 · "))
    }

    // ---------- P1-1：只有通知真实发出才标记已通知 ----------

    @Test
    fun deliveryMarksNotifiedOnlyWhenNotificationWasReallyShown() {
        val item = incoming('a')
        val marked = mutableListOf<String>()
        // 无通知权限（show 返回 false）：不标记，授权后下次同步可补发
        assertFalse(DropDelivery.deliver(item, emptySet(), show = { false }, markNotified = { marked.add(it) }))
        assertTrue(marked.isEmpty())
        // notify 抛异常：同样不标记
        assertFalse(DropDelivery.deliver(item, emptySet(), show = { throw SecurityException("no permission") }, markNotified = { marked.add(it) }))
        assertTrue(marked.isEmpty())
        // 授权后真实发出：标记一次
        assertTrue(DropDelivery.deliver(item, emptySet(), show = { true }, markNotified = { marked.add(it) }))
        assertEquals(listOf(item.id), marked)
        // 已通知过的不再重复弹
        var shown = 0
        assertFalse(DropDelivery.deliver(item, setOf(item.id), show = { shown++; true }, markNotified = { marked.add(it) }))
        assertEquals(0, shown)
        assertEquals(1, marked.size)
    }

    // ---------- P1-2：2xx 也必须带回有效条目 id 才算发送成功 ----------

    @Test
    fun createdItemRequiresValidServerItemId() {
        val id = "0123456789abcdef0123456789abcdef"
        assertEquals(id, DropCreated.requireItemId("{\"item\":{\"id\":\"$id\",\"kind\":\"text\"}}"))
        for (bad in listOf("", "   ", "not json", "<html>ok</html>", "{}", "{\"item\":null}", "{\"item\":{}}", "{\"item\":{\"id\":\"../x\"}}", "[]", "{\"ok\":true}")) {
            try {
                DropCreated.requireItemId(bad)
                throw AssertionError("应判为发送失败: $bad")
            } catch (e: DropHttpException) {
                assertEquals("invalid_response", e.error)
            }
        }
    }

    // ---------- P2-2：中途登录失效时如实统计未发项 ----------

    @Test
    fun sendSummaryCountsItemsSkippedAfterAuthLoss() {
        assertEquals("已发送 3 项到「书房电脑」", DropSendSummary.message("书房电脑", sent = 3, failures = emptyList(), notSentAfterAuthLoss = 0))
        // failures 只含非登录失效的失败；notSentAfterAuthLoss 含遇到 401 的那一项与其后全部未尝试的条目
        assertEquals("已发送 1 项，其余 4 项因登录失效未发，请打开 Orange Hub 重新登录", DropSendSummary.message("书房电脑", sent = 1, failures = emptyList(), notSentAfterAuthLoss = 4))
        assertEquals("登录已失效，5 项均未发出，请打开 Orange Hub 重新登录", DropSendSummary.message("书房电脑", sent = 0, failures = emptyList(), notSentAfterAuthLoss = 5))
        // 401 之前已有非登录原因的失败：分开提示，不把先前失败归成登录失效
        assertEquals(
            "已发送 2 项，失败 1 项：c.bin（超过 50 MB），其余 3 项因登录失效未发，请打开 Orange Hub 重新登录",
            DropSendSummary.message("书房电脑", sent = 2, failures = listOf("c.bin（超过 50 MB）"), notSentAfterAuthLoss = 3)
        )
        assertEquals(
            "失败 1 项：a（网络异常），其余 2 项因登录失效未发，请打开 Orange Hub 重新登录",
            DropSendSummary.message("书房电脑", sent = 0, failures = listOf("a（网络异常）"), notSentAfterAuthLoss = 2)
        )
        assertEquals("已发送 2 项，1 项失败：c.bin（超过 50 MB）", DropSendSummary.message("书房电脑", sent = 2, failures = listOf("c.bin（超过 50 MB）"), notSentAfterAuthLoss = 0))
        assertEquals("发送失败：c.bin（网络异常）", DropSendSummary.message("书房电脑", sent = 0, failures = listOf("c.bin（网络异常）"), notSentAfterAuthLoss = 0))
    }

    // ---------- P2-5：保存位置提示与实际落盘位置一致 ----------

    @Test
    fun saveLocationTextMatchesActualDestination() {
        val pub = DropSavePlanner.plan(fileItem("a.pdf"), sdkInt = 34, hasLegacyWritePermission = false)
        val legacy = DropSavePlanner.plan(fileItem("a.pdf"), sdkInt = 28, hasLegacyWritePermission = false)
        assertEquals("Download/OrangeHub", pub.locationLabel)
        assertEquals("本应用的下载目录（Android/data/…/files/Download/OrangeHub）", legacy.locationLabel)
        assertTrue(DropNotificationText.of(fileItem("a.pdf"), pub.locationLabel).body.endsWith("点按保存到 Download/OrangeHub"))
        val legacyBody = DropNotificationText.of(fileItem("a.pdf"), legacy.locationLabel).body
        assertTrue(legacyBody.endsWith("点按保存到本应用的下载目录（Android/data/…/files/Download/OrangeHub）"))
        assertFalse(legacyBody.contains("点按保存到 Download/OrangeHub"))
    }

    @Test
    fun friendlyDeviceNamesAndSizes() {
        assertEquals("Redmi K70", DropFormat.friendlyDeviceName("  Redmi   K70 ", "Xiaomi", "23113RKC6C"))
        assertEquals("Google Pixel 8", DropFormat.friendlyDeviceName(null, "Google", "Pixel 8"))
        assertEquals("Samsung SM-S9180", DropFormat.friendlyDeviceName("", "samsung", "SM-S9180"))
        assertEquals("HUAWEI Mate 60", DropFormat.friendlyDeviceName(null, "HUAWEI", "HUAWEI Mate 60"))
        assertEquals("Android 手机", DropFormat.friendlyDeviceName(null, null, null))
        assertEquals(40, DropFormat.friendlyDeviceName("x".repeat(80), null, null).length)
        assertEquals("512 B", DropFormat.bytes(512))
        assertEquals("1.5 KB", DropFormat.bytes(1536))
        assertEquals("50.0 MB", DropFormat.bytes(50 * mb))
    }
}
