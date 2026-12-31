import Foundation
@testable import MikanHubCore
import XCTest

/// 协议契约：所有字段名、查询参数名与 `family-hub/drop-relay.js` 一一对应。
final class DropContractTests: XCTestCase {
    func testRegisterDeviceBody() async throws {
        let h = Harness()
        h.transport.handler = { _ in
            Fixtures.json(201, ["me": ["id": Fixtures.meId, "displayName": "我"], "device": ["id": Fixtures.thisDevice, "name": "我的 MacBook", "platform": "mac", "online": false, "lastSeenAt": 1, "isThis": true], "created": true])
        }
        let device = try await DropClient(api: h.api).registerDevice(deviceId: Fixtures.thisDevice, deviceName: "我的 MacBook")
        let req = try XCTUnwrap(h.transport.requests.first)
        XCTAssertEqual(req.method, "POST")
        XCTAssertEqual(req.path, "/api/drop/devices/register")
        XCTAssertEqual(req.json["deviceId"] as? String, Fixtures.thisDevice)
        XCTAssertEqual(req.json["deviceName"] as? String, "我的 MacBook")
        XCTAssertEqual(req.json["platform"] as? String, "mac")
        XCTAssertEqual(req.header("Cookie"), "access_token=session-token")
        XCTAssertTrue(device.isThis)
        XCTAssertEqual(device.userId, Fixtures.meId)
    }

    func testRegisterRejectsInvalidDeviceIdLocally() async {
        let h = Harness()
        await assertThrowsAsync(try await DropClient(api: h.api).registerDevice(deviceId: "bad id!", deviceName: "x"))
        XCTAssertTrue(h.transport.requests.isEmpty)
    }

    func testDirectoryUsesDeviceQueryParameterAndParsesRealShape() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, Fixtures.devicesResponse()) }
        let dir = try await DropClient(api: h.api).fetchDirectory(currentDeviceId: Fixtures.thisDevice)
        let req = try XCTUnwrap(h.transport.requests.first)
        XCTAssertEqual(req.path, "/api/drop/devices")
        XCTAssertEqual(req.query["device"], Fixtures.thisDevice, "服务端读取的是 ?device=，不是 ?deviceId=")
        XCTAssertNil(req.query["deviceId"])

        XCTAssertEqual(dir.me, DropUser(id: Fixtures.meId, displayName: "我"))
        XCTAssertEqual(dir.currentDeviceId, Fixtures.thisDevice)
        XCTAssertEqual(dir.myDevices.map(\.id), [Fixtures.thisDevice, Fixtures.phoneDevice])
        XCTAssertEqual(dir.myDevices.first?.isThis, true)
        XCTAssertEqual(dir.myDevices.last?.userId, Fixtures.meId, "我的设备归属回填为 me.id")
        XCTAssertEqual(dir.familyDevices.first?.userId, Fixtures.momId)
        XCTAssertEqual(dir.familyDevices.first?.userName, "妈妈")
        XCTAssertEqual(dir.familyMembers.map(\.userId), [Fixtures.dadId, Fixtures.momId])
        XCTAssertEqual(dir.familyMembers.first?.devicesCount, 0, "没有设备的家人也会列出")
    }

    func testDirectoryLegacyAliasesStillParse() {
        let root: [String: Any] = [
            "me": ["id": Fixtures.meId, "displayName": "我"],
            "thisDeviceId": Fixtures.thisDevice,
            "mine": [["id": Fixtures.phoneDevice, "name": "我的 iPhone", "online": true]],
            "family": [["userId": Fixtures.momId, "userName": "妈妈", "devices": [["id": Fixtures.momPhone, "name": "iPhone", "online": true]]]],
        ]
        let dir = DropParser.directory(root, fallbackCurrentDeviceId: nil)
        XCTAssertEqual(dir.currentDeviceId, Fixtures.thisDevice)
        XCTAssertEqual(dir.myDevices.map(\.id), [Fixtures.phoneDevice])
        XCTAssertEqual(dir.familyDevices.first?.userId, Fixtures.momId)
        XCTAssertEqual(dir.familyMembers.first?.hasOnlineDevice, true)
    }

    func testSendTextToDeviceSendsDeviceAndUserIds() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(201, ["item": Fixtures.item(outgoing: true, incoming: false)]) }
        let target = DropTarget(kind: .device, deviceId: Fixtures.momPhone, userId: Fixtures.momId, displayName: "妈妈 · iPhone", isOwnDevice: false)
        let item = try await DropClient(api: h.api).sendText(fromDeviceId: Fixtures.thisDevice, target: target, text: "晚上回家吃饭")
        let req = try XCTUnwrap(h.transport.requests.first)
        XCTAssertEqual(req.path, "/api/drop/items")
        XCTAssertEqual(req.header("Content-Type"), "application/json")
        XCTAssertEqual(req.json["fromDeviceId"] as? String, Fixtures.thisDevice)
        XCTAssertEqual(req.json["toDeviceId"] as? String, Fixtures.momPhone)
        XCTAssertEqual(req.json["toUserId"] as? String, Fixtures.momId)
        XCTAssertEqual(req.json["text"] as? String, "晚上回家吃饭")
        XCTAssertEqual(item.id, Fixtures.itemId)
    }

    func testSendToFamilyMemberSendsOnlyUserId() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(201, ["item": Fixtures.item()]) }
        let target = DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸"))
        _ = try await DropClient(api: h.api).sendText(fromDeviceId: Fixtures.thisDevice, target: target, text: "hi")
        let body = try XCTUnwrap(h.transport.requests.first).json
        XCTAssertEqual(body["toUserId"] as? String, Fixtures.dadId)
        XCTAssertNil(body["toDeviceId"], "按人发送不得带 toDeviceId")
    }

    func testTextValidation() async {
        let h = Harness()
        let target = DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸"))
        let client = DropClient(api: h.api)
        await assertThrowsAsync(try await client.sendText(fromDeviceId: Fixtures.thisDevice, target: target, text: "   \n"))
        await assertThrowsAsync(try await client.sendText(fromDeviceId: Fixtures.thisDevice, target: target, text: String(repeating: "字", count: 100_001)))
        let badTarget = DropTarget(kind: .device, deviceId: "x", userId: nil, displayName: "?", isOwnDevice: true)
        await assertThrowsAsync(try await client.sendText(fromDeviceId: Fixtures.thisDevice, target: badTarget, text: "hi"))
        XCTAssertTrue(h.transport.requests.isEmpty, "本地校验失败时不发请求")
    }

    func testSendFileBuildsMultipartMatchingServerParser() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(201, ["item": Fixtures.item(kind: "file", filename: "报告 v2.pdf", size: 11)]) }
        let dir = try makeTempDir("send")
        let file = dir.appendingPathComponent("报告 v2.pdf")
        try write("hello world", to: file)
        let target = DropTarget(kind: .device, deviceId: Fixtures.phoneDevice, userId: Fixtures.meId, displayName: "我的 iPhone", isOwnDevice: true)
        _ = try await DropClient(api: h.api).sendFile(fromDeviceId: Fixtures.thisDevice, target: target, fileURL: file)

        let req = try XCTUnwrap(h.transport.requests.first)
        let ctype = try XCTUnwrap(req.header("Content-Type"))
        XCTAssertTrue(ctype.hasPrefix("multipart/form-data; boundary=MikanHubBoundary"))
        let boundary = String(ctype.split(separator: "=", maxSplits: 1)[1])
        let text = req.bodyText
        XCTAssertEqual(req.header("Content-Length"), String(req.body?.count ?? -1))
        XCTAssertTrue(text.contains("name=\"fromDeviceId\"\r\n\r\n\(Fixtures.thisDevice)\r\n"))
        XCTAssertTrue(text.contains("name=\"toDeviceId\"\r\n\r\n\(Fixtures.phoneDevice)\r\n"))
        XCTAssertTrue(text.contains("name=\"toUserId\"\r\n\r\n\(Fixtures.meId)\r\n"))
        XCTAssertTrue(text.contains("name=\"filename\"\r\n\r\n报告 v2.pdf\r\n"))
        XCTAssertTrue(text.contains("filename*=UTF-8''%E6%8A%A5%E5%91%8A%20v2.pdf"), "中文文件名走 RFC 5987 编码")
        XCTAssertTrue(text.contains("Content-Type: application/pdf\r\n\r\nhello world\r\n--\(boundary)--\r\n"))
        // 文件分段必须在所有文本字段之后（服务端只认第一个 name="file" 分段）
        let fileIdx = try XCTUnwrap(text.range(of: "name=\"file\"")).lowerBound
        let fieldIdx = try XCTUnwrap(text.range(of: "name=\"filename\"")).lowerBound
        XCTAssertLessThan(fieldIdx, fileIdx)
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path).filter { $0.hasPrefix("mikanhub-upload-") }
        XCTAssertTrue(leftovers.isEmpty, "上传临时文件必须清理")
    }

    func testSendFileGuards() async throws {
        let h = Harness()
        let client = DropClient(api: h.api)
        let target = DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸"))
        let dir = try makeTempDir("guards")
        let empty = dir.appendingPathComponent("empty.txt")
        try Data().write(to: empty)
        await assertThrowsAsync(try await client.sendFile(fromDeviceId: Fixtures.thisDevice, target: target, fileURL: empty))
        await assertThrowsAsync(try await client.sendFile(fromDeviceId: Fixtures.thisDevice, target: target, fileURL: dir.appendingPathComponent("missing.bin")))
        await assertThrowsAsync(try await client.sendFile(fromDeviceId: Fixtures.thisDevice, target: target, fileURL: dir), { error in
            XCTAssertTrue((error as? MikanHubError)?.errorDescription?.contains("不是普通文件") == true)
        })
        let big = dir.appendingPathComponent("big.bin")
        FileManager.default.createFile(atPath: big.path, contents: nil)
        let handle = try FileHandle(forWritingTo: big)
        try handle.truncate(atOffset: UInt64(DropClient.maxFileBytes + 1))
        try handle.close()
        await assertThrowsAsync(try await client.sendFile(fromDeviceId: Fixtures.thisDevice, target: target, fileURL: big)) { error in
            XCTAssertTrue((error as? MikanHubError)?.errorDescription?.contains("50 MB") == true)
        }
        XCTAssertTrue(h.transport.requests.isEmpty)
    }

    func testServerErrorsKeepServerMessage() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(413, ["statusCode": 413, "error": "file_too_large", "message": "单个文件不能超过 50 MB", "maxFileBytes": 52_428_800]) }
        let dir = try makeTempDir("413")
        let file = dir.appendingPathComponent("a.txt")
        try write("x", to: file)
        let target = DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸"))
        await assertThrowsAsync(try await DropClient(api: h.api).sendFile(fromDeviceId: Fixtures.thisDevice, target: target, fileURL: file)) { error in
            guard case let .api(status, code, message) = error as? MikanHubError else { return XCTFail("应为 api 错误") }
            XCTAssertEqual(status, 413)
            XCTAssertEqual(code, "file_too_large")
            XCTAssertEqual(message, "单个文件不能超过 50 MB")
        }
    }

    func testUnauthorizedIsDetectable() async {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(401, ["statusCode": 401, "error": "auth_required", "message": "请先登录家庭账号"]) }
        await assertThrowsAsync(try await DropClient(api: h.api).fetchDirectory(currentDeviceId: Fixtures.thisDevice)) { error in
            XCTAssertTrue((error as? MikanHubError)?.isUnauthorized == true)
        }
    }

    func testIncomingFetchUsesDirectionIncoming() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, ["items": [Fixtures.item(), ["noid": true]], "me": ["id": Fixtures.meId], "ttlHours": 24, "maxFileBytes": 52_428_800]) }
        let page = try await DropClient(api: h.api).fetchIncoming(currentDeviceId: Fixtures.thisDevice, limit: 999)
        let items = page.items
        XCTAssertFalse(page.truncated, "未触达上限")
        let req = try XCTUnwrap(h.transport.requests.first)
        XCTAssertEqual(req.path, "/api/drop/items")
        XCTAssertEqual(req.query["direction"], "incoming")
        XCTAssertEqual(req.query["device"], Fixtures.thisDevice)
        XCTAssertEqual(req.query["limit"], "200", "limit 夹到服务端上限 200")
        XCTAssertEqual(items.count, 1, "缺少 id 的条目被忽略")
        XCTAssertEqual(items.first?.from.userName, "妈妈")
        XCTAssertEqual(items.first?.text, "你好")
    }

    func testDeleteAndEventRequests() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, ["ok": true]) }
        let client = DropClient(api: h.api)
        try await client.deleteItem(id: Fixtures.itemId)
        XCTAssertEqual(h.transport.requests.first?.method, "DELETE")
        XCTAssertEqual(h.transport.requests.first?.path, "/api/drop/items/\(Fixtures.itemId)")
        await assertThrowsAsync(try await client.deleteItem(id: "../../api/admin"))

        let ev = try client.eventsRequest(currentDeviceId: Fixtures.thisDevice)
        XCTAssertEqual(ev.url?.path, "/api/drop/events")
        XCTAssertEqual(URLComponents(url: ev.url!, resolvingAgainstBaseURL: false)?.queryItems?.first?.name, "deviceId")
        XCTAssertEqual(ev.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(ev.value(forHTTPHeaderField: "Cookie"), "access_token=session-token")
    }

    func testAPIClientRefusesForeignOrSchemeRelativePaths() throws {
        let h = Harness()
        XCTAssertThrowsError(try h.api.url("//evil.example.com/x"))
        XCTAssertThrowsError(try h.api.url("https://evil.example.com/x"))
        XCTAssertEqual(try h.api.url("/api/drop/items?x=1").absoluteString, "https://hub.example.com/api/drop/items?x=1")
        let noServer = Harness(server: "")
        XCTAssertThrowsError(try noServer.api.url("/api/drop/items"))
    }

    func testItemParserHandlesServerShapes() {
        let file = Fixtures.parsedItem(Fixtures.item(kind: "image", filename: "a.png", size: 1234, toDevice: Fixtures.thisDevice))
        XCTAssertTrue(file.isImage)
        XCTAssertTrue(file.isFile)
        XCTAssertEqual(file.filename, "a.png")
        XCTAssertEqual(file.size, 1234)
        XCTAssertEqual(file.to.deviceId, Fixtures.thisDevice)
        XCTAssertFalse(file.toAnyDevice)
        XCTAssertEqual(file.senderLabel, "妈妈 · 妈妈的 iPhone")
        let text = Fixtures.parsedItem(Fixtures.item())
        XCTAssertTrue(text.isText)
        XCTAssertTrue(text.toAnyDevice)
        XCTAssertNil(text.to.deviceId, "JSON null 解析为 nil")
    }

    func testMimeGuessAndContentDisposition() {
        XCTAssertEqual(MimeTypes.guess("A.PNG"), "image/png")
        XCTAssertEqual(MimeTypes.guess("x.unknownext"), "application/octet-stream")
        let header = MultipartFile.contentDisposition(field: "file", filename: "a\"b\\c%d 中.txt")
        XCTAssertTrue(header.contains("filename=\"a_b_c_d _.txt\""))
        XCTAssertTrue(header.contains("filename*=UTF-8''a%22b%5Cc%25d%20%E4%B8%AD.txt"))
    }
    func testTextBodyIsCheckedAgainstServerJSONLimitInUTF8Bytes() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(201, ["item": Fixtures.item()]) }
        let client = DropClient(api: h.api)
        let target = DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸"))
        // 9 万个汉字：字数没超 10 万上限，但 UTF-8 约 270 KB，超过服务端 256 KB JSON 上限
        await assertThrowsAsync(try await client.sendText(fromDeviceId: Fixtures.thisDevice, target: target, text: String(repeating: "橘", count: 90_000))) { error in
            XCTAssertTrue((error as? MikanHubError)?.errorDescription?.contains("256 KB") == true, "\(error)")
        }
        XCTAssertTrue(h.transport.requests.isEmpty, "本地拦截，不发请求")
        _ = try await client.sendText(fromDeviceId: Fixtures.thisDevice, target: target, text: String(repeating: "橘", count: 80_000))
        let sent = try XCTUnwrap(h.transport.requests.first?.body)
        XCTAssertLessThanOrEqual(sent.count, DropClient.maxJSONBodyBytes)
    }

    func testRenameDeviceUsesPatch() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, ["device": ["id": Fixtures.thisDevice, "name": "书房 Mac", "platform": "mac", "online": true, "lastSeenAt": 1, "isThis": true]]) }
        let device = try await DropClient(api: h.api).renameDevice(deviceId: Fixtures.thisDevice, name: "  书房 Mac  ")
        let req = try XCTUnwrap(h.transport.requests.first)
        XCTAssertEqual(req.method, "PATCH")
        XCTAssertEqual(req.path, "/api/drop/devices/\(Fixtures.thisDevice)")
        XCTAssertEqual(req.json["name"] as? String, "书房 Mac")
        XCTAssertEqual(device.name, "书房 Mac")
        await assertThrowsAsync(try await DropClient(api: h.api).renameDevice(deviceId: Fixtures.thisDevice, name: "   "))
    }
}
