import XCTest
@testable import MikanHubCore

/// 按脚本返回的「用当前凭据复核」替身，记录每次调用的尝试序号。
private final class RecheckScript: @unchecked Sendable {
    private let lock = NSLock()
    private var queue: [UnauthorizedRecheckVerdict]
    private let fallback: UnauthorizedRecheckVerdict
    private let onCall: (@Sendable () -> Void)?
    private var attempts: [Int] = []

    /// `onCall`：每次复核时执行（例如模拟复核本身耗时，推进测试时钟）。
    init(_ queue: [UnauthorizedRecheckVerdict], then fallback: UnauthorizedRecheckVerdict = .resumeSync, onCall: (@Sendable () -> Void)? = nil) {
        self.queue = queue
        self.fallback = fallback
        self.onCall = onCall
    }

    func next(attempt: Int) -> UnauthorizedRecheckVerdict {
        onCall?()
        lock.lock(); defer { lock.unlock() }
        attempts.append(attempt)
        if queue.isEmpty {
            return fallback
        }
        return queue.removeFirst()
    }

    var recordedAttempts: [Int] {
        lock.lock(); defer { lock.unlock() }
        return attempts
    }
}

/// 记录引擎的每次等待；第 `stopAfter` 次等待时抛出取消，让 `run()` 在有限轮次后结束（不会真的等待）。
private final class SleepScript: @unchecked Sendable {
    private let lock = NSLock()
    private var delays: [TimeInterval] = []
    private let stopAfter: Int

    init(stopAfter: Int) {
        self.stopAfter = stopAfter
    }

    func sleep(_ delay: TimeInterval) throws {
        lock.lock()
        delays.append(delay)
        let count: Int = delays.count
        lock.unlock()
        if count >= stopAfter {
            throw CancellationError()
        }
    }

    var recorded: [TimeInterval] {
        lock.lock(); defer { lock.unlock() }
        return delays
    }
}

/// 同步引擎的 401 复核与恢复全部发生在同一个引擎实例、同一个 `run()` 循环里（review R4-01 / R4-02 / R4-03）。
final class DropSyncRecoveryTests: XCTestCase {
    private let otherItemId: String = "abababababababababababababababab"

    private func unauthorized() -> HTTPResponse {
        Fixtures.json(401, ["statusCode": 401, "error": "auth_required", "message": "请先登录家庭账号"])
    }

    private func makeEngine(
        _ h: Harness,
        client: DropClient? = nil,
        allowRegistration: Bool,
        recheck: RecheckScript?,
        sleeps: SleepScript,
        updates: Box<[DropSyncUpdate]>,
        persistence: InMemoryLedgerPersistence = InMemoryLedgerPersistence(LedgerState(baselineDone: true)),
        now: @escaping @Sendable () -> Date = { Date(timeIntervalSince1970: 1_800_000_000) }
    ) -> DropSyncEngine {
        let recheckClosure: (@Sendable (Int) async -> UnauthorizedRecheckVerdict)?
        if let script = recheck {
            recheckClosure = { attempt in script.next(attempt: attempt) }
        } else {
            recheckClosure = nil
        }
        let engine: DropSyncEngine = DropSyncEngine(
            client: client ?? DropClient(api: h.api),
            configStore: h.store,
            persistence: persistence,
            allowRegistration: allowRegistration,
            sleeper: { delay in try sleeps.sleep(delay) },
            recheckCredentials: recheckClosure,
            now: now
        )
        engine.onUpdate = { update in updates.mutate { $0.append(update) } }
        return engine
    }

    private func count(_ updates: [DropSyncUpdate], _ target: DropSyncUpdate) -> Int {
        updates.filter { $0 == target }.count
    }

    private func textItemJSON(id: String) -> String {
        let data: Data = (try? JSONSerialization.data(withJSONObject: Fixtures.item(id: id))) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    private func fileItemJSON(id: String) -> String {
        let data: Data = (try? JSONSerialization.data(withJSONObject: Fixtures.item(id: id, kind: "file", text: nil, filename: "a.pdf", size: 5))) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    // MARK: R4-01 非终止性 401（目录刷新）

    /// 订阅在线时目录刷新返回 401：复核通过后什么都不重启，同一条订阅继续处理后续事件，收件只通知一次。
    func testDirectoryRefresh401NeverRestartsTheLiveSubscription() async {
        let h: Harness = Harness()
        let devicesCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices":
                devicesCalls.mutate { $0 += 1 }
                // 第 1 次冷启动核验、第 2 次连前刷新成功；第 3 次（devices 事件触发的刷新）用旧凭据返回 401。
                return devicesCalls.value >= 3 ? self.unauthorized() : Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        let json: String = textItemJSON(id: otherItemId)
        h.transport.linesHandler = { _ in
            (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: devices", "data: {}", "", "event: drop", "data: " + json, ""])
        }
        let recheck: RecheckScript = RecheckScript([.resumeSync])
        let sleeps: SleepScript = SleepScript(stopAfter: 1)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        await engine.run()

        XCTAssertEqual(recheck.recordedAttempts, [1], "目录刷新的 401 只复核一次")
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1, "订阅没有被替换或重启")
        let delivered: [IncomingDelivery] = updates.value.compactMap { update -> IncomingDelivery? in
            if case let .incoming(delivery) = update { return delivery }
            return nil
        }
        XCTAssertEqual(delivered.map { $0.item.id }, [otherItemId], "401 之后同一条订阅继续收件，且只通知一次")
        XCTAssertTrue(updates.value.contains { if case .directoryFailed = $0 { return true } else { return false } })
    }

    /// 目录刷新 401 且复核确认当前凭据失效：只通知 App 结束会话（由 App 停止引擎），引擎自己不重启订阅。
    func testDirectoryRefresh401ReportsUnauthorizedOnlyWhenRecheckConfirms() async {
        let h: Harness = Harness()
        let devicesCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices":
                devicesCalls.mutate { $0 += 1 }
                return devicesCalls.value >= 3 ? self.unauthorized() : Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: devices", "data: {}", ""]) }
        let recheck: RecheckScript = RecheckScript([.endSession])
        let sleeps: SleepScript = SleepScript(stopAfter: 1)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(count(updates.value, .unauthorized), 1)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1)
    }

    /// review R6-01：建连前的目录刷新返回 401，复核确认失效，并像 App 一样同步取消引擎任务：本轮不再建立事件流。
    func testConfirmedSignOutDuringPreStreamRefreshNeverOpensTheStream() async {
        let h: Harness = Harness()
        let devicesCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices":
                devicesCalls.mutate { $0 += 1 }
                // 第 1 次冷启动核验成功；第 2 次（建连前刷新）返回 401。
                return devicesCalls.value >= 2 ? self.unauthorized() : Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", ""]) }
        // 复核在引擎任务内执行：确认失效时取消当前任务，模拟 App 结束会话时同步取消同步任务。
        let recheck: RecheckScript = RecheckScript([.endSession], onCall: { withUnsafeCurrentTask { $0?.cancel() } })
        let sleeps: SleepScript = SleepScript(stopAfter: 1)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        let run: Task<Void, Never> = Task.detached { await engine.run() }
        await run.value

        XCTAssertEqual(devicesCalls.value, 2)
        XCTAssertEqual(recheck.recordedAttempts, [1])
        XCTAssertEqual(count(updates.value, .unauthorized), 1)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 0, "会话已结束，不再建立事件流")
        XCTAssertTrue(sleeps.recorded.isEmpty)
    }

    // MARK: R4-02 退避只在补收成功、且正常结束或稳定连接后清零

    /// 每轮都先 ready、随后补收 401：复核通过后按 1、2、4、8、16 秒退避，不会以 0 秒原地重连。
    func testPersistentCatchUp401BacksOffInsteadOfSpinning() async {
        let h: Harness = Harness()
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return self.unauthorized()
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", ""]) }
        let recheck: RecheckScript = RecheckScript([])
        let sleeps: SleepScript = SleepScript(stopAfter: 5)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(sleeps.recorded, [1, 2, 4, 8, 16])
        XCTAssertEqual(recheck.recordedAttempts.count, 5)
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 5, "任何时刻只有一条订阅，逐轮串行")
    }

    /// 补收成功、随后自动下载持续 401：连上即失败的订阅不清零退避。撤销的收件记录仍在同一个引擎里，不会丢。
    func testPersistentAutoDownload401BacksOff() async throws {
        let h: Harness = Harness(downloadDirectory: try makeTempDir("r4dl").path)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.downloadHandler = { _ in (nil, self.unauthorized()) }
        let json: String = fileItemJSON(id: otherItemId)
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: drop", "data: " + json, ""]) }
        let persistence: InMemoryLedgerPersistence = InMemoryLedgerPersistence(LedgerState(baselineDone: true))
        let sleeps: SleepScript = SleepScript(stopAfter: 5)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: RecheckScript([]), sleeps: sleeps, updates: updates, persistence: persistence)
        await engine.run()
        XCTAssertEqual(sleeps.recorded, [1, 2, 4, 8, 16])
        XCTAssertFalse(persistence.state.entries.contains { $0.id == otherItemId }, "401 撤销了「已处理」记录，之后还能收到")
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
    }

    /// 补收先失败两次、第三次成功且订阅正常结束：只有这次完整订阅之后退避才清零。
    func testBackoffResetsOnlyAfterASuccessfulCatchUp() async {
        let h: Harness = Harness()
        let itemsCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items":
                itemsCalls.mutate { $0 += 1 }
                return itemsCalls.value <= 2 ? self.unauthorized() : Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", ""]) }
        let sleeps: SleepScript = SleepScript(stopAfter: 3)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let recheck: RecheckScript = RecheckScript([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(sleeps.recorded, [1, 2, 1])
        XCTAssertEqual(recheck.recordedAttempts.count, 2)
    }

    /// 补收成功后稳定连接超过 30 秒才出错断开：视为连接稳定，退避清零。
    func testStableConnectionResetsBackoffEvenIfItLaterDrops() async throws {
        let h: Harness = Harness(downloadDirectory: try makeTempDir("r4stable").path)
        let clock: Box<Date> = Box(Date(timeIntervalSince1970: 1_800_000_000))
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.downloadHandler = { _ in
            // 补收成功后连接稳定了 60 秒，才在自动下载时出错。
            clock.mutate { $0 = $0.addingTimeInterval(60) }
            return (nil, self.unauthorized())
        }
        let json: String = fileItemJSON(id: otherItemId)
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: drop", "data: " + json, ""]) }
        let sleeps: SleepScript = SleepScript(stopAfter: 3)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: RecheckScript([]), sleeps: sleeps, updates: updates, now: { clock.value })
        await engine.run()
        XCTAssertEqual(sleeps.recorded, [1, 1, 1])
    }

    /// review R5-03：补收成功后立即因 401 断开，复核本身花了 35 秒。稳定时长从补收成功算到断开（0 秒），
    /// 不含复核耗时，因此退避照常增长为 1、2、4，不会被误判为「稳定连接」而清零。
    func testRecheckDurationDoesNotCountAsStableConnection() async throws {
        let h: Harness = Harness(downloadDirectory: try makeTempDir("r5recheck").path)
        let clock: Box<Date> = Box(Date(timeIntervalSince1970: 1_800_000_000))
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.downloadHandler = { _ in (nil, self.unauthorized()) }
        let json: String = fileItemJSON(id: otherItemId)
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: drop", "data: " + json, ""]) }
        let recheck: RecheckScript = RecheckScript([], onCall: { clock.mutate { $0 = $0.addingTimeInterval(35) } })
        let sleeps: SleepScript = SleepScript(stopAfter: 3)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates, now: { clock.value })
        await engine.run()
        XCTAssertEqual(recheck.recordedAttempts.count, 3)
        XCTAssertEqual(sleeps.recorded, [1, 2, 4])
    }

    func testResetPolicy() {
        XCTAssertTrue(ReconnectBackoff.shouldReset(endedWithError: false, connectedFor: 0))
        XCTAssertFalse(ReconnectBackoff.shouldReset(endedWithError: true, connectedFor: 5))
        XCTAssertTrue(ReconnectBackoff.shouldReset(endedWithError: true, connectedFor: 30))
    }

    // MARK: R4-03 首次登记 401

    /// 刚授权的 Mac 首次登记返回 401，复核通过：同一个循环保留登记资格，第二次登记成功并建立订阅，绝不标记为已移除。
    func testFirstRegistration401KeepsRegistrationRightsAfterRecheck() async {
        let h: Harness = Harness()
        let registerCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices/register":
                registerCalls.mutate { $0 += 1 }
                return registerCalls.value == 1 ? self.unauthorized() : Fixtures.json(200, ["device": ["id": Fixtures.thisDevice, "name": "Mac"], "created": true])
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: ready", "data: {}", ""]) }
        let sleeps: SleepScript = SleepScript(stopAfter: 2)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: true, recheck: RecheckScript([]), sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(registerCalls.value, 2)
        XCTAssertFalse(h.store.load().deviceDisabled, "从未登记成功的 Mac 不能被当作「已移除」")
        XCTAssertFalse(updates.value.contains { if case .deviceRemoved = $0 { return true } else { return false } })
        XCTAssertTrue(updates.value.contains(.state(.connected)))
        XCTAssertEqual(sleeps.recorded, [1, 1])
    }

    /// 登记在复核后成功、随后服务端真实移除本机：照常持久化停用并停止，不会再次登记。
    func testRealRemovalAfterRecoveredRegistrationStillStops() async {
        let h: Harness = Harness()
        let registerCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices/register":
                registerCalls.mutate { $0 += 1 }
                return registerCalls.value == 1 ? self.unauthorized() : Fixtures.json(200, ["created": true])
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (HTTPResponse(status: 200), ["event: device_removed", "data: {}", ""]) }
        let sleeps: SleepScript = SleepScript(stopAfter: 5)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: true, recheck: RecheckScript([]), sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(registerCalls.value, 2)
        XCTAssertTrue(h.store.load().deviceDisabled)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1)
        XCTAssertEqual(sleeps.recorded, [1])
    }

    /// 首次登记 401 且复核确认失效：通知 App 结束会话，不标记为已移除，不再登记。
    func testRegistration401WithConfirmedSignOutStopsWithoutMarkingRemoved() async {
        let h: Harness = Harness()
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices/register": return self.unauthorized()
            default: return HTTPResponse(status: 404)
            }
        }
        let sleeps: SleepScript = SleepScript(stopAfter: 5)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: true, recheck: RecheckScript([.endSession]), sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(h.transport.requests(path: "/api/drop/devices/register").count, 1)
        XCTAssertEqual(count(updates.value, .unauthorized), 1)
        XCTAssertEqual(updates.value.last, .state(.signedOut))
        XCTAssertFalse(h.store.load().deviceDisabled)
        XCTAssertTrue(sleeps.recorded.isEmpty)
    }

    // MARK: 复核本身失败

    /// 复核离线：提示并按复核退避重试，随后复核通过，在同一个循环里按重连退避继续。
    func testRecheckFailureIsReportedAndRetriedThenResumes() async {
        let h: Harness = Harness()
        let streams: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in
            streams.mutate { $0 += 1 }
            if streams.value == 1 {
                return (self.unauthorized(), [])
            }
            return (HTTPResponse(status: 200), ["event: ready", "data: {}", ""])
        }
        let recheck: RecheckScript = RecheckScript([.retry(after: 2, reason: "网络不可用"), .resumeSync])
        let sleeps: SleepScript = SleepScript(stopAfter: 3)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(recheck.recordedAttempts, [1, 2])
        XCTAssertEqual(sleeps.recorded, [2, 1, 1])
        XCTAssertEqual(count(updates.value, .credentialRecheckFailed(reason: "网络不可用", syncWillRetry: true)), 1, "终止性 401：提示引擎会自动重试")
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
        XCTAssertTrue(updates.value.contains(.state(.connected)))
    }

    /// review R5-02：目录刷新的 401 复核失败时订阅照常运行、不会自动重试复核，提示必须如实说明（不能说「会自动重试」）。
    func testDirectoryRecheckFailureIsReportedAsNotRetried() async {
        let h: Harness = Harness()
        let devicesCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices":
                devicesCalls.mutate { $0 += 1 }
                return devicesCalls.value >= 3 ? self.unauthorized() : Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        let json: String = textItemJSON(id: otherItemId)
        h.transport.linesHandler = { _ in
            (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: devices", "data: {}", "", "event: drop", "data: " + json, ""])
        }
        let recheck: RecheckScript = RecheckScript([.retry(after: 2, reason: "网络不可用")])
        let sleeps: SleepScript = SleepScript(stopAfter: 1)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, allowRegistration: false, recheck: recheck, sleeps: sleeps, updates: updates)
        await engine.run()
        XCTAssertEqual(recheck.recordedAttempts, [1], "非终止性路径不自动重试复核")
        XCTAssertEqual(count(updates.value, .credentialRecheckFailed(reason: "网络不可用", syncWillRetry: false)), 1)
        XCTAssertEqual(count(updates.value, .credentialRecheckFailed(reason: "网络不可用", syncWillRetry: true)), 0)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1)
        XCTAssertEqual(sleeps.recorded, [1], "订阅正常结束后才按重连退避等待，复核失败本身不等待")
        XCTAssertTrue(updates.value.contains { if case .incoming = $0 { return true } else { return false } }, "收件订阅不受影响")
    }

    // MARK: 就地轮换凭据后恢复（R3-02 的单引擎版本）

    /// 事件流用旧凭据 A 在途时主窗提交了 B，A 返回 401；同一个引擎用当前凭据复核通过后重新订阅，新请求带 B。
    func testRotatedCredentialsResumeInTheSameEngine() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let cookieB: StoredCookie = StoredCookie(name: "access_token", value: "renewed-token", domain: "hub.example.com", path: "/", expiresAt: nil, secure: true, httpOnly: true, hostOnly: true)
        let pinned: APIClient = h.api.pinned(to: sessionA)
        let mainAPI: APIClient = h.api
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            case "/api/family/me":
                let authed: Bool = r.header("Cookie") == "access_token=renewed-token"
                let body: [String: Any] = ["authenticated": authed, "user": ["id": Fixtures.meId]]
                return Fixtures.json(200, body)
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { r in
            if r.header("Cookie") == "access_token=session-token" {
                _ = try pinned.vault.replaceCookies(ifMatching: sessionA, with: [cookieB])
                return (self.unauthorized(), [])
            }
            return (HTTPResponse(status: 200), ["event: ready", "data: {}", ""])
        }
        let sleeps: SleepScript = SleepScript(stopAfter: 2)
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = DropSyncEngine(
            client: DropClient(api: pinned),
            configStore: h.store,
            persistence: InMemoryLedgerPersistence(LedgerState(baselineDone: true)),
            allowRegistration: false,
            sleeper: { delay in try sleeps.sleep(delay) },
            recheckCredentials: { attempt in
                guard let current = pinned.vault.current else { return .endSession }
                let result: Result<SessionCheckResult, Error>
                do {
                    result = .success(try await DesktopAuthClient(api: mainAPI.pinned(to: current)).checkSession())
                } catch {
                    result = .failure(error)
                }
                return UnauthorizedRecheck.verdict(result: result, expectedUserId: current.userId, attempt: attempt)
            },
            now: { Date(timeIntervalSince1970: 1_800_000_000) }
        )
        engine.onUpdate = { update in updates.mutate { $0.append(update) } }
        await engine.run()

        let eventCookies: [String?] = h.transport.requests(path: "/api/drop/events").map { $0.header("Cookie") }
        XCTAssertEqual(eventCookies, ["access_token=session-token", "access_token=renewed-token"])
        XCTAssertTrue(updates.value.contains(.state(.connected)))
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
        XCTAssertEqual(sleeps.recorded, [1, 1])
    }
}
