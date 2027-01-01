import XCTest
@testable import MikanHubCore

/// 可暂停的 `/api/family/me` 复核替身：复核进入后挂起，由测试决定何时、以什么结果返回。
@MainActor
private final class PausableCheck {
    private var pending: CheckedContinuation<Result<SessionCheckResult, Error>, Never>?
    private var abandoned: Bool = false
    private(set) var checkedSessions: [StoredSession] = []

    func check(_ session: StoredSession) async -> Result<SessionCheckResult, Error> {
        checkedSessions.append(session)
        if abandoned {
            return .failure(CancellationError())
        }
        return await withCheckedContinuation { continuation in
            pending = continuation
        }
    }

    /// 等待复核进入挂起状态；最多约 5 秒，超时返回 false（测试随即失败，不会挂死）。
    func waitForEntry() async -> Bool {
        for _ in 0..<500 {
            if pending != nil { return true }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        return pending != nil
    }

    func release(_ result: Result<SessionCheckResult, Error>) {
        let continuation = pending
        pending = nil
        continuation?.resume(returning: result)
    }

    /// 超时放弃：已挂起的复核以失败返回，之后到达的复核立即失败，被测流程必然有界结束。
    func abandon() {
        abandoned = true
        release(.failure(CancellationError()))
    }
}

/// 所有测试共用的 401 响应（全局函数：`@Sendable` 传输替身里调用它，不捕获测试实例）。
private func deniedResponse() -> HTTPResponse {
    Fixtures.json(401, ["statusCode": 401, "error": "auth_required", "message": "请先登录家庭账号"])
}

/// 以钥匙串（`SessionVault`）为准的会话替身：续期就地轮换 Cookie，结束会话时清除这场登录。
@MainActor
private final class SessionLedger {
    let vault: SessionVault
    private(set) var ended: [StoredSession] = []
    private(set) var log: [String] = []

    init(vault: SessionVault) {
        self.vault = vault
    }

    func end(_ session: StoredSession) {
        ended.append(session)
        log.append("end")
        _ = try? vault.clear(ifMatching: session)
    }

    func note(_ entry: String) {
        log.append(entry)
    }
}

private struct VerifierEntryTimeout: Error {}

/// review R5-01：复核结论与结束会话在同一段主线程同步代码里完成，复核期间提交的续期不会被异步送达的失效结论误删。
final class RecheckGateTests: XCTestCase {
    private let renewedCookie: StoredCookie = StoredCookie(name: "access_token", value: "renewed-token", domain: "hub.example.com", path: "/", expiresAt: nil, secure: true, httpOnly: true, hostOnly: true)

    private let signedOut: SessionCheckResult = SessionCheckResult(authenticated: false, userId: nil, displayName: nil)

    @MainActor
    private func makeGate(_ ledger: SessionLedger, _ pausable: PausableCheck) -> CredentialRecheckGate {
        CredentialRecheckGate(hooks: CredentialRecheckHooks(
            currentSession: { ledger.vault.current },
            check: { session in await pausable.check(session) },
            endSession: { session in ledger.end(session) }
        ))
    }

    @MainActor
    private func awaitEntry(_ pausable: PausableCheck) async throws {
        guard await pausable.waitForEntry() else {
            pausable.abandon()
            XCTFail("复核没有在期限内开始")
            throw VerifierEntryTimeout()
        }
    }

    // MARK: 闸门本身

    /// 复核 A 途中提交了续期 B，随后 A 的「未登录」结论才到：不结束任何会话，钥匙串保留 B，结论为用新凭据继续。
    @MainActor
    func testRenewalCommittedDuringRecheckIsNeverEnded() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let ledger: SessionLedger = SessionLedger(vault: h.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)

        let round: Task<UnauthorizedRecheckVerdict, Never> = Task { await gate.recheck(attempt: 1) }
        try await awaitEntry(pausable)
        let renewed: StoredSession? = try h.vault.replaceCookies(ifMatching: sessionA, with: [renewedCookie])
        XCTAssertNotNil(renewed)
        pausable.release(.success(signedOut))
        let verdict: UnauthorizedRecheckVerdict = await round.value

        XCTAssertEqual(verdict, .resumeSync)
        XCTAssertTrue(ledger.ended.isEmpty, "续期后的新会话不能被旧凭据的失效结论清除")
        XCTAssertEqual(h.vault.current?.cookies.map { $0.value }, ["renewed-token"])
        XCTAssertEqual(pausable.checkedSessions.map { $0.cookies.map { $0.value } }, [["session-token"]])
    }

    /// 没有续期：确认失效时在返回结论之前就同步结束了这场登录；之后再提交基于 A 的续期一律落空（没有可插入的窗口）。
    @MainActor
    func testConfirmedInvalidEndsSessionBeforeTheVerdictIsReturned() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let ledger: SessionLedger = SessionLedger(vault: h.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)

        let round: Task<UnauthorizedRecheckVerdict, Never> = Task {
            let verdict: UnauthorizedRecheckVerdict = await gate.recheck(attempt: 1)
            ledger.note("verdict")
            return verdict
        }
        try await awaitEntry(pausable)
        pausable.release(.success(signedOut))
        let verdict: UnauthorizedRecheckVerdict = await round.value

        XCTAssertEqual(verdict, .endSession)
        XCTAssertEqual(ledger.ended, [sessionA])
        XCTAssertEqual(ledger.log, ["end", "verdict"], "结束会话先于结论返回")
        XCTAssertNil(h.vault.current)
        XCTAssertNil(try h.vault.replaceCookies(ifMatching: sessionA, with: [renewedCookie]), "结束之后基于旧登录的续期不会写入")
    }

    /// 复核期间会话已被别处结束（退出 / 换账号）：按已结束处理，不再重复结束。
    @MainActor
    func testSessionEndedElsewhereDuringRecheck() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let ledger: SessionLedger = SessionLedger(vault: h.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)

        let round: Task<UnauthorizedRecheckVerdict, Never> = Task { await gate.recheck(attempt: 1) }
        try await awaitEntry(pausable)
        XCTAssertTrue(try h.vault.clear(ifMatching: sessionA))
        pausable.release(.success(signedOut))
        let verdict: UnauthorizedRecheckVerdict = await round.value

        XCTAssertEqual(verdict, .endSession)
        XCTAssertTrue(ledger.ended.isEmpty)
    }

    /// 复核请求本身失败：既不结束会话，也不假装已恢复。
    @MainActor
    func testRecheckFailureKeepsTheSession() async throws {
        let h: Harness = Harness()
        let ledger: SessionLedger = SessionLedger(vault: h.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)

        let round: Task<UnauthorizedRecheckVerdict, Never> = Task { await gate.recheck(attempt: 2) }
        try await awaitEntry(pausable)
        pausable.release(.failure(URLError(.notConnectedToInternet)))
        let verdict: UnauthorizedRecheckVerdict = await round.value

        guard case let .retry(after, _) = verdict else {
            return XCTFail("期望 .retry，实际 \(verdict)")
        }
        XCTAssertEqual(after, UnauthorizedRecheck.backoff(attempt: 2))
        XCTAssertTrue(ledger.ended.isEmpty)
        XCTAssertNotNil(h.vault.current)
    }

    // MARK: 接上同步引擎的完整时序

    private func makeEngine(_ h: Harness, pinned: APIClient, gate: CredentialRecheckGate, sleeps: Box<[TimeInterval]>, stopAfter: Int, updates: Box<[DropSyncUpdate]>) -> DropSyncEngine {
        let engine: DropSyncEngine = DropSyncEngine(
            client: DropClient(api: pinned),
            configStore: h.store,
            persistence: InMemoryLedgerPersistence(LedgerState(baselineDone: true)),
            allowRegistration: false,
            sleeper: { delay in
                sleeps.mutate { $0.append(delay) }
                if sleeps.value.count >= stopAfter { throw CancellationError() }
            },
            recheckCredentials: { attempt in await gate.recheck(attempt: attempt) },
            now: { Date(timeIntervalSince1970: 1_800_000_000) }
        )
        engine.onUpdate = { update in updates.mutate { $0.append(update) } }
        return engine
    }

    private func count(_ updates: [DropSyncUpdate], _ target: DropSyncUpdate) -> Int {
        updates.filter { $0 == target }.count
    }

    /// 订阅用 A 收到 401 → 引擎复核 A（挂起）→ 主窗提交续期 B → A 的「未登录」结论到达：
    /// 会话不被结束，钥匙串保留 B，同一个引擎用 B 重新订阅并连上，且从未发出 `.unauthorized`。
    @MainActor
    func testEngineResumesWithRenewalCommittedDuringRecheck() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let pinned: APIClient = h.api.pinned(to: sessionA)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { r in
            if r.header("Cookie") == "access_token=session-token" {
                return (deniedResponse(), [])
            }
            return (HTTPResponse(status: 200), ["event: ready", "data: {}", ""])
        }
        let ledger: SessionLedger = SessionLedger(vault: pinned.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)
        let sleeps: Box<[TimeInterval]> = Box([])
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, pinned: pinned, gate: gate, sleeps: sleeps, stopAfter: 2, updates: updates)

        let run: Task<Void, Never> = Task.detached { await engine.run() }
        do {
            try await awaitEntry(pausable)
        } catch {
            await run.value
            throw error
        }
        _ = try pinned.vault.replaceCookies(ifMatching: sessionA, with: [renewedCookie])
        pausable.release(.success(signedOut))
        await run.value

        XCTAssertTrue(ledger.ended.isEmpty, "续期后的新会话没有被清除")
        XCTAssertEqual(pinned.vault.current?.cookies.map { $0.value }, ["renewed-token"])
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
        XCTAssertFalse(updates.value.contains(.state(.signedOut)))
        XCTAssertTrue(updates.value.contains(.state(.connected)))
        let eventCookies: [String?] = h.transport.requests(path: "/api/drop/events").map { $0.header("Cookie") }
        XCTAssertEqual(eventCookies, ["access_token=session-token", "access_token=renewed-token"], "同一个引擎、串行的两条订阅，第二条带新凭据")
        XCTAssertEqual(sleeps.value, [1, 1])
    }

    /// 同样的时序但没有续期：闸门先同步结束 A，引擎随后才发出 `.unauthorized`（只是通知）并停止。
    @MainActor
    func testEngineStopsAfterTheGateEndedTheSession() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let pinned: APIClient = h.api.pinned(to: sessionA)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices": return Fixtures.json(200, Fixtures.devicesResponse())
            default: return HTTPResponse(status: 404)
            }
        }
        h.transport.linesHandler = { _ in (deniedResponse(), []) }
        let ledger: SessionLedger = SessionLedger(vault: pinned.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)
        let sleeps: Box<[TimeInterval]> = Box([])
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, pinned: pinned, gate: gate, sleeps: sleeps, stopAfter: 3, updates: updates)

        let run: Task<Void, Never> = Task.detached { await engine.run() }
        do {
            try await awaitEntry(pausable)
        } catch {
            await run.value
            throw error
        }
        pausable.release(.success(signedOut))
        await run.value

        XCTAssertEqual(ledger.ended, [sessionA])
        XCTAssertNil(pinned.vault.current)
        XCTAssertEqual(count(updates.value, .unauthorized), 1)
        XCTAssertEqual(updates.value.last, .state(.signedOut))
        XCTAssertTrue(sleeps.value.isEmpty)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1)
    }

    /// 非终止性路径（目录刷新 401）同样走闸门：复核 A 途中提交了 B，订阅不被替换、会话不被结束，后续收件照常。
    @MainActor
    func testDirectoryRecheckWithRenewalKeepsTheLiveSubscription() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let pinned: APIClient = h.api.pinned(to: sessionA)
        let devicesCalls: Box<Int> = Box(0)
        h.transport.handler = { r in
            switch r.path {
            case "/api/drop/devices":
                devicesCalls.mutate { $0 += 1 }
                return devicesCalls.value >= 3 ? deniedResponse() : Fixtures.json(200, Fixtures.devicesResponse())
            case "/api/drop/items": return Fixtures.json(200, ["items": []])
            default: return HTTPResponse(status: 404)
            }
        }
        let itemId: String = "abababababababababababababababab"
        let data: Data = try JSONSerialization.data(withJSONObject: Fixtures.item(id: itemId))
        let json: String = String(decoding: data, as: UTF8.self)
        h.transport.linesHandler = { _ in
            (HTTPResponse(status: 200), ["event: ready", "data: {}", "", "event: devices", "data: {}", "", "event: drop", "data: " + json, ""])
        }
        let ledger: SessionLedger = SessionLedger(vault: pinned.vault)
        let pausable: PausableCheck = PausableCheck()
        let gate: CredentialRecheckGate = makeGate(ledger, pausable)
        let sleeps: Box<[TimeInterval]> = Box([])
        let updates: Box<[DropSyncUpdate]> = Box([])
        let engine: DropSyncEngine = makeEngine(h, pinned: pinned, gate: gate, sleeps: sleeps, stopAfter: 1, updates: updates)

        let run: Task<Void, Never> = Task.detached { await engine.run() }
        do {
            try await awaitEntry(pausable)
        } catch {
            await run.value
            throw error
        }
        _ = try pinned.vault.replaceCookies(ifMatching: sessionA, with: [renewedCookie])
        pausable.release(.success(signedOut))
        await run.value

        XCTAssertTrue(ledger.ended.isEmpty)
        XCTAssertEqual(count(updates.value, .unauthorized), 0)
        XCTAssertEqual(h.transport.requests(path: "/api/drop/events").count, 1, "订阅没有被替换或重启")
        let delivered: [String] = updates.value.compactMap { update -> String? in
            if case let .incoming(delivery) = update { return delivery.item.id }
            return nil
        }
        XCTAssertEqual(delivered, [itemId])
    }
}
