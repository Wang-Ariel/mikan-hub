import Foundation
@testable import MikanHubCore
import XCTest

final class InboxAndSyncTests: XCTestCase {
    // MARK: NotifiedLedger

    func testLedgerDeduplicatesWithTTLAndBound() {
        let now = Box(Date(timeIntervalSince1970: 1_000))
        let ledger = NotifiedLedger(ttl: 60, maxEntries: 3, clock: { now.value })
        XCTAssertTrue(ledger.markIfNew("a"))
        XCTAssertFalse(ledger.markIfNew("a"), "同一条目不重复通知")
        XCTAssertFalse(ledger.markIfNew(""))
        XCTAssertTrue(ledger.markIfNew("b"))
        XCTAssertTrue(ledger.markIfNew("c"))
        XCTAssertTrue(ledger.markIfNew("d"))
        XCTAssertEqual(ledger.count, 3, "超过上限淘汰最旧记录")
        XCTAssertFalse(ledger.contains("a"))
        now.value = now.value.addingTimeInterval(61)
        XCTAssertEqual(ledger.count, 0, "TTL 到期自动清理")
        XCTAssertTrue(ledger.markIfNew("b"))
    }

    func testLedgerSnapshotRestoreSurvivesRestart() {
        let now = Date()
        let first = NotifiedLedger(ttl: 3600, clock: { now })
        _ = first.markIfNew("x")
        first.remember("y")
        let snap = first.snapshot()
        let second = NotifiedLedger(ttl: 3600, clock: { now })
        second.restore(snap + [NotifiedLedger.Entry(id: "old", expiresAt: now.addingTimeInterval(-1))])
        XCTAssertFalse(second.markIfNew("x"))
        XCTAssertFalse(second.markIfNew("y"))
        XCTAssertTrue(second.markIfNew("old"), "已过期的快照条目不恢复")
    }

    // MARK: IncomingFilter

    func testIncomingFilterMatchesWindowsSemantics() {
        let me = Fixtures.thisDevice
        let toAny = Fixtures.parsedItem(Fixtures.item(toDevice: nil))
        XCTAssertTrue(IncomingFilter.shouldNotify(toAny, currentDeviceId: me), "发给我（不限设备）→ 通知")
        let toThis = Fixtures.parsedItem(Fixtures.item(toDevice: me))
        XCTAssertTrue(IncomingFilter.shouldNotify(toThis, currentDeviceId: me))
        let toOtherOwn = Fixtures.parsedItem(Fixtures.item(toDevice: Fixtures.phoneDevice, toThisDevice: false))
        XCTAssertFalse(IncomingFilter.shouldNotify(toOtherOwn, currentDeviceId: me), "定向发给我另一台设备 → 本机不弹")
        let echo = Fixtures.parsedItem(Fixtures.item(fromUser: Fixtures.meId, fromDevice: me, toUser: Fixtures.momId, outgoing: true, incoming: false, toThisDevice: false))
        XCTAssertFalse(IncomingFilter.shouldNotify(echo, currentDeviceId: me), "自己发出的回声不弹")
        let selfToPhone = Fixtures.parsedItem(Fixtures.item(fromUser: Fixtures.meId, fromDevice: me, toUser: Fixtures.meId, toDevice: Fixtures.phoneDevice, outgoing: true, incoming: true, toThisDevice: false))
        XCTAssertFalse(IncomingFilter.shouldNotify(selfToPhone, currentDeviceId: me))
        let fromPhoneToMac = Fixtures.parsedItem(Fixtures.item(fromUser: Fixtures.meId, fromDevice: Fixtures.phoneDevice, toUser: Fixtures.meId, toDevice: me, outgoing: true, incoming: true, toThisDevice: true))
        XCTAssertTrue(IncomingFilter.shouldNotify(fromPhoneToMac, currentDeviceId: me), "手机发给本机 → 通知")
    }

    // MARK: SSE

    func testSSEParserDispatchesEventsAndHeartbeats() {
        var p = SSEParser()
        XCTAssertNil(p.feed("retry: 3000"))
        XCTAssertNil(p.feed(""))
        XCTAssertEqual(p.retryMillis, 3000)
        XCTAssertNil(p.feed("event: ready"))
        XCTAssertNil(p.feed("data: {\"user\":{\"id\":\"user-me\"},\"deviceId\":\"\(Fixtures.thisDevice)\"}"))
        XCTAssertEqual(p.feed(""), .ready(userId: Fixtures.meId, deviceId: Fixtures.thisDevice))
        XCTAssertEqual(p.feed(": ping 123"), .heartbeat)

        let itemJSON = String(data: try! JSONSerialization.data(withJSONObject: Fixtures.item()), encoding: .utf8)!
        XCTAssertNil(p.feed("event: drop"))
        XCTAssertNil(p.feed("data:" + itemJSON))
        guard case let .drop(item)? = p.feed("") else { return XCTFail("应解析出 drop 事件") }
        XCTAssertEqual(item.id, Fixtures.itemId)

        XCTAssertNil(p.feed("event: delete"))
        XCTAssertNil(p.feed("data: {\"id\":\"\(Fixtures.itemId)\"}"))
        XCTAssertEqual(p.feed(""), .delete(id: Fixtures.itemId))

        XCTAssertNil(p.feed("event: devices"))
        XCTAssertNil(p.feed("data: {\"at\":1}"))
        XCTAssertEqual(p.feed(""), .devicesChanged)

        XCTAssertNil(p.feed("event: device_removed"))
        XCTAssertNil(p.feed("data: {\"deviceId\":\"\(Fixtures.thisDevice)\"}"))
        XCTAssertEqual(p.feed(""), .deviceRemoved(deviceId: Fixtures.thisDevice))

        XCTAssertNil(p.feed("event: drop"))
        XCTAssertNil(p.feed("data: {not json"))
        XCTAssertNil(p.feed(""), "损坏的 data 被忽略，不崩溃")
    }

    func testSSEMultilineDataIsJoined() {
        var p = SSEParser()
        _ = p.feed("event: delete")
        _ = p.feed("data: {\"id\":")
        _ = p.feed("data: \"\(Fixtures.itemId)\"}")
        XCTAssertEqual(p.feed(""), .delete(id: Fixtures.itemId))
    }

    func testLineSplitterHandlesAllNewlineStylesAndKeepsEmptyLines() {
        var s = LineSplitter()
        var lines: [String] = []
        for b in Array("a\r\n\r\nb\rc\n\nd".utf8) {
            if let l = s.push(b) { lines.append(l) }
        }
        if let l = s.flush() { lines.append(l) }
        XCTAssertEqual(lines, ["a", "", "b", "c", "", "d"])
    }

    func testBackoffGrowsAndCaps() {
        var b = ReconnectBackoff(base: 1, cap: 8)
        XCTAssertEqual((0..<6).map { _ in b.nextDelay() }, [1, 2, 4, 8, 8, 8])
        b.reset()
        XCTAssertEqual(b.nextDelay(), 1)
    }

    // MARK: DropSyncEngine

    private final class Collector: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: [DropSyncUpdate] = []

        func append(_ u: DropSyncUpdate) {
            lock.lock(); defer { lock.unlock() }
            stored.append(u)
        }

        var updates: [DropSyncUpdate] {
            lock.lock(); defer { lock.unlock() }
            return stored
        }

        var incoming: [IncomingDelivery] {
            updates.compactMap { update -> IncomingDelivery? in
                if case let .incoming(d) = update { return d }
                return nil
            }
        }
    }

    private func makeEngine(_ h: Harness, ledger: LedgerState = LedgerState(), allowRegistration: Bool = true, store: ConfigStore? = nil) -> (DropSyncEngine, Collector, InMemoryLedgerPersistence) {
        let persistence = InMemoryLedgerPersistence(ledger)
        let engine = DropSyncEngine(client: DropClient(api: h.api), configStore: store ?? h.store, persistence: persistence, allowRegistration: allowRegistration, sleeper: { _ in })
        let c = Collector()
        engine.onUpdate = { c.append($0) }
        return (engine, c, persistence)
    }

    func testFirstCatchUpEstablishesBaselineWithoutNotifying() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, ["items": [Fixtures.item()]]) }
        let (engine, c, persistence) = makeEngine(h)
        try await engine.catchUp()
        XCTAssertTrue(c.incoming.isEmpty, "首次运行不弹历史传书")
        XCTAssertTrue(persistence.state.baselineDone)
        XCTAssertEqual(persistence.state.entries.map(\.id), [Fixtures.itemId])
        guard case let .inbox(items)? = c.updates.first else { return XCTFail("应先推送收件列表") }
        XCTAssertEqual(items.count, 1)
    }

    func testLaterCatchUpNotifiesOnlyNewItemsOnce() async throws {
        let h = Harness()
        let newId = "fedcba9876543210fedcba9876543210"
        h.transport.handler = { _ in Fixtures.json(200, ["items": [Fixtures.item(), Fixtures.item(id: newId, text: "新消息")]]) }
        let seen = LedgerState(baselineDone: true, entries: [NotifiedLedger.Entry(id: Fixtures.itemId, expiresAt: Date().addingTimeInterval(3600))])
        let (engine, c, _) = makeEngine(h, ledger: seen)
        try await engine.catchUp()
        XCTAssertEqual(c.incoming.map(\.item.id), [newId])
        try await engine.catchUp()
        XCTAssertEqual(c.incoming.count, 1, "重复补收不会重复通知")
        try await engine.process(.drop(Fixtures.parsedItem(Fixtures.item(id: newId))))
        XCTAssertEqual(c.incoming.count, 1, "SSE 推送与补收之间也去重")
    }

    func testSentItemsAreNotEchoedAsIncoming() async throws {
        let h = Harness()
        let (engine, c, _) = makeEngine(h)
        let sent = Fixtures.parsedItem(Fixtures.item(fromUser: Fixtures.meId, fromDevice: Fixtures.thisDevice, toUser: Fixtures.meId, toDevice: nil, outgoing: true, incoming: true, toThisDevice: true))
        engine.rememberSent(sent)
        try await engine.process(.drop(sent))
        XCTAssertTrue(c.incoming.isEmpty)
    }

    func testIncomingFileIsAutoDownloadedIntoConfiguredDirectory() async throws {
        let dl = try makeTempDir("dl")
        let h = Harness(downloadDirectory: dl.path)
        let fileId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        h.transport.downloadHandler = { r in
            XCTAssertEqual(r.path, "/api/drop/items/\(fileId)/file")
            XCTAssertEqual(r.header("Cookie"), "access_token=session-token")
            return (Data("12345".utf8), HTTPResponse(status: 200, headers: ["Content-Length": "5"]))
        }
        let (engine, c, _) = makeEngine(h, ledger: LedgerState(baselineDone: true))
        try await engine.process(.drop(Fixtures.parsedItem(Fixtures.item(id: fileId, kind: "file", filename: "../../照片.jpg", size: 5))))
        let delivery = try XCTUnwrap(c.incoming.first)
        XCTAssertNil(delivery.downloadError)
        XCTAssertEqual(delivery.localFileURL?.lastPathComponent, "照片.jpg", "路径穿越被清洗为单个文件名")
        XCTAssertEqual(delivery.localFileURL?.deletingLastPathComponent().standardizedFileURL.path, dl.standardizedFileURL.path)
        XCTAssertEqual(try Data(contentsOf: try XCTUnwrap(delivery.localFileURL)), Data("12345".utf8))
    }

    func testDownloadFailureIsReportedNotSilent() async throws {
        let dl = try makeTempDir("dlfail")
        let h = Harness(downloadDirectory: dl.path)
        h.transport.downloadHandler = { _ in (nil, Fixtures.json(410, ["statusCode": 410, "error": "gone", "message": "文件已被清理"])) }
        let (engine, c, _) = makeEngine(h, ledger: LedgerState(baselineDone: true))
        try await engine.process(.drop(Fixtures.parsedItem(Fixtures.item(id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", kind: "file", filename: "a.zip", size: 5))))
        XCTAssertEqual(c.incoming.first?.downloadError, "文件已被清理")
        XCTAssertNil(c.incoming.first?.localFileURL)
    }

    func testDeleteAndDevicesEvents() async throws {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, Fixtures.devicesResponse()) }
        let (engine, c, _) = makeEngine(h)
        try await engine.process(.delete(id: Fixtures.itemId))
        try await engine.process(.devicesChanged)
        XCTAssertEqual(c.updates.first, .deleted(Fixtures.itemId))
        guard case let .directory(dir)? = c.updates.last else { return XCTFail("devices 事件应刷新目录") }
        XCTAssertEqual(dir.myDevices.count, 2)
        XCTAssertTrue(engine.isDirectoryFresh)
        XCTAssertNotNil(engine.directory)
    }

    func testDirectoryFailureKeepsPreviousDirectory() async {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, Fixtures.devicesResponse()) }
        let (engine, c, _) = makeEngine(h)
        await engine.refreshDirectory()
        h.transport.handler = { _ in Fixtures.json(503, ["statusCode": 503, "error": "family_unavailable", "message": "家人列表暂时无法加载，请稍后重试"]) }
        await engine.refreshDirectory()
        XCTAssertEqual(c.updates.last, .directoryFailed("家人列表暂时无法加载，请稍后重试"))
        XCTAssertEqual(engine.directory?.familyMembers.count, 2, "加载失败不清空旧目录，不会把家人误判为已移除")
    }

    func testRunStopsOnUnauthorized() async {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(401, ["statusCode": 401, "error": "auth_required", "message": "请先登录家庭账号"]) }
        let (engine, c, _) = makeEngine(h)
        await engine.run()
        XCTAssertTrue(c.updates.contains(.unauthorized))
        XCTAssertEqual(c.updates.last, .state(.signedOut))
    }

    func testRunRegistersCatchesUpStreamsAndStopsWhenDeviceRemoved() async {
        let h = Harness()
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices/register": return Fixtures.json(200, ["device": ["id": Fixtures.thisDevice, "name": "Mac"], "created": false])
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": [Fixtures.item()]])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { r in
            XCTAssertEqual(r.query["deviceId"], Fixtures.thisDevice)
            return (HTTPResponse(status: 200, headers: ["Content-Type": "text/event-stream"]), [
                "retry: 3000", "",
                "event: ready", "data: {\"user\":{\"id\":\"user-me\"},\"deviceId\":\"\(Fixtures.thisDevice)\"}", "",
                ": ping 1",
                "event: device_removed", "data: {\"deviceId\":\"\(Fixtures.thisDevice)\"}", "",
            ])
        }
        let (engine, c, _) = makeEngine(h)
        await engine.run()
        let paths = h.transport.requests.map(\.path)
        XCTAssertEqual(paths.first, "/api/drop/devices/register")
        let eventsIdx = try? XCTUnwrap(paths.firstIndex(of: "/api/drop/events"))
        let itemsIdx = try? XCTUnwrap(paths.firstIndex(of: "/api/drop/items"))
        XCTAssertNotNil(eventsIdx)
        XCTAssertNotNil(itemsIdx)
        XCTAssertLessThan(eventsIdx ?? 99, itemsIdx ?? -1, "先建立 SSE 订阅，收到 ready 后才补收，补收与订阅之间没有漏收窗口")
        XCTAssertTrue(c.updates.contains(.state(.connected)))
        XCTAssertEqual(c.updates.last, .deviceRemoved(persistError: nil), "本机被移除后停止，不自动重新登记")
        XCTAssertEqual(h.transport.requests(path: "/api/drop/devices/register").count, 1)
        XCTAssertTrue(h.store.load().deviceDisabled, "被移除状态持久化")
    }

    func testRunReconnectsWithBackoffAfterStreamEnds() async {
        let h = Harness()
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices/register": return Fixtures.json(200, ["created": false])
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        let streams = Box(0)
        h.transport.linesHandler = { _ in
            streams.mutate { $0 += 1 }
            if streams.value >= 3 {
                return (HTTPResponse(status: 200), ["event: device_removed", "data: {}", ""])
            }
            return (HTTPResponse(status: 200), ["event: ready", "data: {}", ""])
        }
        let (engine, c, _) = makeEngine(h)
        await engine.run()
        let reconnects = c.updates.filter { update -> Bool in
            if case .state(.reconnecting) = update { return true }
            return false
        }
        XCTAssertEqual(reconnects.count, 2)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/items").count, 2, "每次连上（收到 ready）都补收一次；没收到 ready 的连接不补收")
    }
    // MARK: 补收窗口、截断提示、被移除设备停用持久化、目录失效

    private func routes(items: [[String: Any]] = []) -> (MockTransport.Recorded) throws -> HTTPResponse {
        { r in
            switch r.path {
            case "/api/drop/devices/register": return Fixtures.json(200, ["device": ["id": Fixtures.thisDevice, "name": "Mac"], "created": false])
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": items])
            default: return HTTPResponse(status: 404)
            }
        }
    }

    func testDropArrivingDuringCatchUpIsNotifiedOnce() async {
        let h = Harness()
        let fresh = Fixtures.item(id: "abababababababababababababababab", text: "补收期间刚到的消息")
        h.transport.handler = routes(items: [fresh])
        let json = String(data: try! JSONSerialization.data(withJSONObject: fresh), encoding: .utf8)!
        h.transport.linesHandler = { _ in
            (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: drop", "data: " + json, "", "event: device_removed", "data: {}", ""])
        }
        let (engine, c, _) = makeEngine(h, ledger: LedgerState(baselineDone: true))
        await engine.run()
        XCTAssertEqual(c.incoming.map(\.item.id), ["abababababababababababababababab"], "补收与 SSE 推送的同一条只通知一次")
    }

    func testDeviceRemovedStaysDisabledAcrossRestart() async {
        let h = Harness()
        h.transport.handler = routes()
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: device_removed", "data: {}", ""]) }
        let (first, _, _) = makeEngine(h)
        await first.run()
        XCTAssertTrue(h.store.load().deviceDisabled)

        let before = h.transport.requests.count
        let (second, c, _) = makeEngine(h)
        await second.run()
        XCTAssertEqual(c.updates, [.deviceRemoved(persistError: nil)], "重启后直接停在已移除状态")
        XCTAssertEqual(h.transport.requests.count, before, "绝不偷偷重新登记或连接")
    }

    func testEventsNotFoundForThisDeviceDisablesInsteadOfReRegistering() async {
        let h = Harness()
        h.transport.handler = routes()
        h.transport.linesHandler = { _ in
            (Fixtures.json(404, ["statusCode": 404, "error": "device_not_registered", "message": "本机尚未登记，请重新打开 App"]), [])
        }
        let (engine, c, _) = makeEngine(h)
        await engine.run()
        XCTAssertEqual(c.updates.last, .deviceRemoved(persistError: nil))
        XCTAssertTrue(h.store.load().deviceDisabled)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/devices/register").count, 1)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1, "不会循环重试")
    }

    func testCatchUpUsesMaxLimitAndReportsTruncation() async throws {
        let h = Harness()
        let many = (0..<200).map { Fixtures.item(id: String(format: "%032lx", $0 + 1), createdAt: Int64(1_700_000_000_000 + $0)) }
        h.transport.handler = { _ in Fixtures.json(200, ["items": many]) }
        let (engine, c, _) = makeEngine(h)
        try await engine.catchUp()
        XCTAssertEqual(h.transport.requests.first?.query["limit"], "200")
        XCTAssertTrue(c.updates.contains(.catchUpTruncated(limit: 200)), "触达上限必须明确提示")

        let h2 = Harness()
        h2.transport.handler = { _ in Fixtures.json(200, ["items": [Fixtures.item()]]) }
        let (engine2, c2, _) = makeEngine(h2)
        try await engine2.catchUp()
        XCTAssertFalse(c2.updates.contains(.catchUpTruncated(limit: 200)))
    }

    func testDirectoryFailureRevokesAutoSendEligibility() async {
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(200, Fixtures.devicesResponse()) }
        let (engine, _, _) = makeEngine(h)
        await engine.refreshDirectory()
        XCTAssertTrue(engine.isDirectoryFresh)
        h.transport.handler = { _ in throw URLError(.timedOut) }
        await engine.refreshDirectory()
        XCTAssertFalse(engine.isDirectoryFresh, "刷新失败立即取消直发资格")
        XCTAssertNotNil(engine.directory, "旧目录保留用于展示")
        h.transport.handler = { _ in Fixtures.json(200, Fixtures.devicesResponse()) }
        await engine.refreshDirectory()
        XCTAssertTrue(engine.isDirectoryFresh)
    }
    // MARK: 冷启动核验登记、自动下载 401、停用写盘失败

    func testColdStartRestoreNeverRegistersAndDisablesWhenDeviceVanishedOffline() async {
        let h = Harness()
        var root = Fixtures.devicesResponse(currentDeviceId: nil)
        var mine = root["myDevices"] as! [[String: Any]]
        mine.removeAll { ($0["id"] as? String) == Fixtures.thisDevice }
        root["myDevices"] = mine
        root["mine"] = mine
        let devices = root
        h.transport.handler = { r in
            r.path == "/api/drop/devices" ? Fixtures.json(200, devices) : Fixtures.json(201, ["created": true])
        }
        let (engine, c, _) = makeEngine(h, allowRegistration: false)
        await engine.run()
        XCTAssertTrue(h.transport.requests(path: "/api/drop/devices/register").isEmpty, "冷启动恢复绝不新建登记")
        XCTAssertTrue(h.transport.requests(path: "/api/drop/events").isEmpty)
        XCTAssertEqual(c.updates.last, .deviceRemoved(persistError: nil))
        XCTAssertTrue(h.store.load().deviceDisabled, "离线期间被移除：重启后停用并持久化")
    }

    func testColdStartRestoreProceedsWhenStillRegistered() async {
        let h = Harness()
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: device_removed", "data: {}", ""]) }
        let (engine, c, _) = makeEngine(h, allowRegistration: false)
        await engine.run()
        XCTAssertTrue(h.transport.requests(path: "/api/drop/devices/register").isEmpty)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1, "核验通过后正常连接")
        XCTAssertTrue(c.updates.contains(.state(.connected)))
    }

    func testAutoDownloadUnauthorizedStopsSyncAndKeepsItemForNextLogin() async {
        let h = Harness(downloadDirectory: try! makeTempDir("dl401").path)
        let fileId = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices/register": return Fixtures.json(200, ["created": false])
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.downloadHandler = { _ in (nil, Fixtures.json(401, ["statusCode": 401, "error": "auth_required", "message": "请先登录家庭账号"])) }
        let json = String(data: try! JSONSerialization.data(withJSONObject: Fixtures.item(id: fileId, kind: "file", filename: "a.pdf", size: 5)), encoding: .utf8)!
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: drop", "data: " + json, "", "event: delete", "data: {\"id\":\"\(fileId)\"}", ""]) }
        let (engine, c, persistence) = makeEngine(h, ledger: LedgerState(baselineDone: true))
        await engine.run()
        XCTAssertTrue(c.updates.contains(.unauthorized), "自动下载 401 = 登录失效，通知 App 清理会话")
        XCTAssertEqual(c.updates.last, .state(.signedOut))
        XCTAssertTrue(c.incoming.isEmpty)
        XCTAssertFalse(c.updates.contains(.deleted(fileId)), "401 后立即停止，不再处理后续事件")
        XCTAssertFalse(persistence.state.entries.contains { $0.id == fileId }, "撤销已处理记录，重新登录后还能收到")
    }

    private final class FailingSaveStore: ConfigStore, @unchecked Sendable {
        let inner: InMemoryConfigStore
        init(_ inner: InMemoryConfigStore) { self.inner = inner }
        func load() -> AppConfig { inner.load() }
        func save(_ config: AppConfig) throws { throw MikanHubError.io("磁盘已满") }
    }

    func testDisablePersistenceFailureIsReportedNotSwallowed() async {
        let h = Harness()
        h.transport.handler = { r in
            r.path == "/api/drop/devices/register" ? Fixtures.json(200, ["created": false]) : Fixtures.json(200, Fixtures.devicesResponse())
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: device_removed", "data: {}", ""]) }
        let (engine, c, _) = makeEngine(h, store: FailingSaveStore(h.store))
        await engine.run()
        XCTAssertEqual(c.updates.last, .deviceRemoved(persistError: "磁盘已满"), "写盘失败原因随移除事件一次性投递")
        let removals = c.updates.filter { if case .deviceRemoved = $0 { return true } else { return false } }
        XCTAssertEqual(removals.count, 1, "只投递一条移除事件，不拆成两条互相覆盖")
        XCTAssertFalse(c.updates.contains(.state(.deviceRemoved)))
    }
}
