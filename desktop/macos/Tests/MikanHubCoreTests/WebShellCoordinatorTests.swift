import XCTest
@testable import MikanHubCore

/// 等不到核验进入时由测试帮助方法抛出，测试以失败结束（而不是跳过或挂起）。
private struct VerifierEntryTimeout: Error {}

/// 可暂停的 `/api/family/me` 核验替身：测试决定何时、以什么结果放行。
/// 所有等待都有时限：等不到核验进入时替身进入「放弃」状态，已挂起的核验立即以取消错误结束，
/// 之后才到达的核验也直接抛错，测试任务一定能结束，不会拖到 CI 作业超时。
@MainActor
private final class PausableVerifier {
    private var continuation: CheckedContinuation<SessionCheckResult, Error>?
    private var entryWaiters: [CheckedContinuation<Bool, Never>] = []
    private(set) var isAbandoned: Bool = false
    private(set) var calls: Int = 0

    var isWaiting: Bool { continuation != nil }

    func verify(_ candidate: StoredSession) async throws -> SessionCheckResult {
        calls += 1
        if isAbandoned {
            throw CancellationError()
        }
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<SessionCheckResult, Error>) in
            continuation = cont
            resumeEntryWaiters(with: true)
        }
    }

    /// 有时限地等待核验进入挂起状态。超时返回 false，并放弃替身（见类型说明）。
    func waitForEntry(timeoutNanoseconds: UInt64) async -> Bool {
        if continuation != nil {
            return true
        }
        if isAbandoned {
            return false
        }
        let timer: Task<Void, Never> = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: timeoutNanoseconds)
            guard !Task.isCancelled else { return }
            self?.resumeEntryWaiters(with: false)
        }
        let entered: Bool = await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
            entryWaiters.append(cont)
        }
        timer.cancel()
        if !entered {
            abandon()
        }
        return entered
    }

    func release(_ result: SessionCheckResult) {
        let cont: CheckedContinuation<SessionCheckResult, Error>? = continuation
        continuation = nil
        cont?.resume(returning: result)
    }

    /// 结束一切等待：挂起中的核验以取消错误返回，之后的核验立即抛错。
    func abandon() {
        isAbandoned = true
        resumeEntryWaiters(with: false)
        let cont: CheckedContinuation<SessionCheckResult, Error>? = continuation
        continuation = nil
        cont?.resume(throwing: CancellationError())
    }

    private func resumeEntryWaiters(with entered: Bool) {
        let waiters: [CheckedContinuation<Bool, Never>] = entryWaiters
        entryWaiters = []
        for waiter in waiters {
            waiter.resume(returning: entered)
        }
    }
}

/// 记录会话副作用的菜单栏替身。
@MainActor
private final class FakeMenuBar {
    var webCookies: [WebCookieRecord] = []
    var current: StoredSession?
    var commits: [[StoredCookie]] = []
    var ends: [WebShellSessionEndReason] = []
    var endFailure: String?

    init(current: StoredSession) {
        self.current = current
    }
}

final class WebShellCoordinatorTests: XCTestCase {
    private let server: URL = URL(string: "https://mikanhub.local")!

    private func cookie(_ value: String) -> StoredCookie {
        StoredCookie(name: "access_token", value: value, domain: "mikanhub.local", path: "/", expiresAt: nil, secure: true, httpOnly: true, hostOnly: true)
    }

    private func session(_ value: String) -> StoredSession {
        StoredSession(serverUrl: "https://mikanhub.local", cookies: [cookie(value)], userId: "u1")
    }

    @MainActor
    private func makeCoordinator(menu: FakeMenuBar, verifier: PausableVerifier, baseline: StoredSession) -> WebShellCookieSyncCoordinator {
        let hooks: WebShellSessionHooks = WebShellSessionHooks(
            readCookies: { menu.webCookies },
            verify: { candidate in try await verifier.verify(candidate) },
            isCurrentLogin: { baseline in
                guard let current = menu.current else { return false }
                return StoredSession.sameLogin(current, baseline)
            },
            commitRenewal: { cookies, baseline in
                guard let current = menu.current, StoredSession.sameLogin(current, baseline) else { return .stale }
                var renewed: StoredSession = current
                renewed.cookies = cookies
                menu.current = renewed
                menu.commits.append(cookies)
                return .committed(renewed)
            },
            endSession: { _, reason in
                menu.ends.append(reason)
                if let failure = menu.endFailure {
                    return failure
                }
                menu.current = nil
                return nil
            },
            now: { Date(timeIntervalSince1970: 1_800_000_000) }
        )
        return WebShellCookieSyncCoordinator(baseline: baseline, serverUrl: server, hooks: hooks)
    }

    private static let entryTimeoutNanoseconds: UInt64 = 5_000_000_000

    /// 等核验进入挂起状态；超时则放弃替身、等这一轮以失败结束后抛错，调用方的测试立即终止。
    @MainActor
    private func awaitVerifierEntry(_ verifier: PausableVerifier, round: Task<WebShellFlushOutcome, Never>) async throws {
        if await verifier.waitForEntry(timeoutNanoseconds: WebShellCoordinatorTests.entryTimeoutNanoseconds) {
            return
        }
        _ = await round.value
        XCTFail("核验替身未在时限内被调用")
        throw VerifierEntryTimeout()
    }

    /// R2-01：核验挂起期间网页登出（Cookie 变化推进代次），旧核验结果放行后不得写回，这一轮必须作废。
    @MainActor
    func testRenewalVerifiedAfterAWebLogoutIsNeverCommitted() async throws {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]

        let flush: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: flush) }
        try await awaitVerifierEntry(verifier, round: round)

        // 网页完成登出：Cookie 消失，观察者推进代次。
        menu.webCookies = []
        let later: UInt64 = coordinator.noteChange()
        verifier.release(SessionCheckResult(authenticated: true, userId: "u1", displayName: nil))
        let outcome: WebShellFlushOutcome = await round.value

        XCTAssertEqual(outcome, .superseded)
        XCTAssertTrue(menu.commits.isEmpty, "被取代的一轮不能写回钥匙串")
        XCTAssertEqual(menu.current, a)

        // 退出循环重读：这次处理最新的登出。
        let next: WebShellFlushOutcome = await coordinator.run(generation: later)
        XCTAssertEqual(next, .synced)
        XCTAssertEqual(menu.ends, [.webSignedOut])
        XCTAssertNil(menu.current)
        XCTAssertEqual(WebShellQuitPolicy.decision(after: next), .quit)
    }

    /// R2-01：旧核验返回「换了账号」也不能清掉当前状态。
    @MainActor
    func testStaleAccountChangeDoesNotEndTheSession() async throws {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        try await awaitVerifierEntry(verifier, round: round)
        _ = coordinator.noteChange()
        verifier.release(SessionCheckResult(authenticated: true, userId: "u2", displayName: nil))
        let outcome: WebShellFlushOutcome = await round.value
        XCTAssertEqual(outcome, .superseded)
        XCTAssertTrue(menu.ends.isEmpty)
        XCTAssertEqual(menu.current, a)
    }

    @MainActor
    func testCurrentRenewalOfTheSameUserIsCommitted() async throws {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        try await awaitVerifierEntry(verifier, round: round)
        verifier.release(SessionCheckResult(authenticated: true, userId: "u1", displayName: nil))
        let outcome: WebShellFlushOutcome = await round.value
        XCTAssertEqual(outcome, .synced)
        XCTAssertEqual(menu.commits, [[cookie("b")]])
        XCTAssertEqual(coordinator.baseline.cookies, [cookie("b")])
    }

    /// R2-02：换账号 / 登出时钥匙串删除失败必须作为失败传出，退出时询问用户。
    @MainActor
    func testKeychainDeleteFailureIsPropagatedNotReportedAsSynced() async throws {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        menu.endFailure = "删除钥匙串会话失败：模拟故障"
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)

        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        try await awaitVerifierEntry(verifier, round: round)
        verifier.release(SessionCheckResult(authenticated: true, userId: "u2", displayName: nil))
        let outcome: WebShellFlushOutcome = await round.value
        XCTAssertEqual(outcome, .failed("删除钥匙串会话失败：模拟故障"))
        XCTAssertEqual(menu.ends, [.accountChanged])
        guard case .askUser = WebShellQuitPolicy.decision(after: outcome) else {
            return XCTFail("删除失败不能静默退出")
        }

        menu.webCookies = []
        let logout: WebShellFlushOutcome = await coordinator.run(generation: coordinator.noteChange())
        XCTAssertEqual(logout, .failed("删除钥匙串会话失败：模拟故障"))
    }

    /// R2-02：拒绝写回的结果在退出时不能当作同步成功（窗口隐藏时也一样）。
    @MainActor
    func testRejectedCookiesBlockSilentQuit() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        var downgraded: WebCookieRecord = WebCookieBridge.record(from: cookie("b"))
        downgraded.httpOnly = false
        menu.webCookies = [downgraded]
        let outcome: WebShellFlushOutcome = await coordinator.run(generation: coordinator.noteChange())
        guard case .rejected = outcome else {
            return XCTFail("属性降级必须被拒绝：\(outcome)")
        }
        XCTAssertEqual(verifier.calls, 0)
        XCTAssertTrue(menu.commits.isEmpty)
        guard case .askUser = WebShellQuitPolicy.decision(after: outcome) else {
            return XCTFail("被拒绝的登录变化不能静默退出")
        }
    }

    /// R3-01：核验迟迟不来时，等待有时限地失败，迟到的核验立即抛错，这一轮一定结束，替身里不留挂起的 continuation。
    @MainActor
    func testLateVerificationNeverHangsTheTest() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]

        // 门闩：核验要等到等待期限过后才会到达。
        let entered: Bool = await verifier.waitForEntry(timeoutNanoseconds: 50_000_000)
        XCTAssertFalse(entered)
        XCTAssertTrue(verifier.isAbandoned)

        let outcome: WebShellFlushOutcome = await coordinator.run(generation: coordinator.noteChange())
        guard case .failed = outcome else {
            return XCTFail("迟到的核验应以失败结束这一轮：\(outcome)")
        }
        XCTAssertEqual(verifier.calls, 1)
        XCTAssertFalse(verifier.isWaiting, "替身里不得留下挂起的核验")
        XCTAssertTrue(menu.commits.isEmpty)
        XCTAssertEqual(menu.current, a)
    }

    /// 放弃替身时，已经挂起的核验也会立刻结束。
    @MainActor
    func testAbandonReleasesAPendingVerification() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        let entered: Bool = await verifier.waitForEntry(timeoutNanoseconds: WebShellCoordinatorTests.entryTimeoutNanoseconds)
        XCTAssertTrue(entered)
        verifier.abandon()
        let outcome: WebShellFlushOutcome = await round.value
        guard case .failed = outcome else {
            return XCTFail("被放弃的核验应以失败结束这一轮：\(outcome)")
        }
        XCTAssertFalse(verifier.isWaiting)
        XCTAssertTrue(menu.commits.isEmpty)
    }

    func testPendingCleanupAlwaysAsksBeforeQuit() {
        guard case .askUser(let text) = WebShellQuitPolicy.decision(after: .synced, pendingCleanup: "模拟故障") else {
            return XCTFail("仍有未清除的会话时不能静默退出")
        }
        XCTAssertTrue(text.contains("模拟故障"))
        XCTAssertEqual(WebShellQuitPolicy.decision(after: .synced, pendingCleanup: nil), .quit)
    }

    // MARK: Stale 401 recheck (R3-02)

    func testRecheckResumesSyncOnlyWhenCurrentCredentialsAreValid() {
        let ok: Result<SessionCheckResult, Error> = .success(SessionCheckResult(authenticated: true, userId: "u1", displayName: nil))
        XCTAssertEqual(UnauthorizedRecheck.verdict(result: ok, expectedUserId: "u1", attempt: 1), .resumeSync)
        let signedOut: Result<SessionCheckResult, Error> = .success(SessionCheckResult(authenticated: false, userId: nil, displayName: nil))
        XCTAssertEqual(UnauthorizedRecheck.verdict(result: signedOut, expectedUserId: "u1", attempt: 1), .endSession)
        let otherUser: Result<SessionCheckResult, Error> = .success(SessionCheckResult(authenticated: true, userId: "u2", displayName: nil))
        XCTAssertEqual(UnauthorizedRecheck.verdict(result: otherUser, expectedUserId: "u1", attempt: 1), .endSession)
        let unauthorized: Result<SessionCheckResult, Error> = .failure(MikanHubError.unauthenticated)
        XCTAssertEqual(UnauthorizedRecheck.verdict(result: unauthorized, expectedUserId: "u1", attempt: 1), .endSession)
    }

    func testRecheckNetworkFailureRetriesWithBackoffInsteadOfGivingUp() {
        let offline: Result<SessionCheckResult, Error> = .failure(MikanHubError.io("网络不可用"))
        guard case .retry(let first, let reason) = UnauthorizedRecheck.verdict(result: offline, expectedUserId: "u1", attempt: 1) else {
            return XCTFail("复核失败必须退避重试")
        }
        XCTAssertEqual(first, 2)
        XCTAssertTrue(reason.contains("网络不可用"))
        XCTAssertEqual(UnauthorizedRecheck.backoff(attempt: 3), 8)
        XCTAssertEqual(UnauthorizedRecheck.backoff(attempt: 6), 60)
        XCTAssertEqual(UnauthorizedRecheck.backoff(attempt: 50), 60)
    }

    /// R3-02：引擎用旧凭据 A 发出的事件流请求在途时，主窗提交了同账号的 B（就地轮换）；A 的 401 让引擎停止。
    /// 用当前凭据复核通过后，用同一个客户端重新订阅：新请求带 B，只有一条订阅，恢复 connected。
    func testSyncResumesWithRotatedCredentialsAfterAStale401() async throws {
        let h: Harness = Harness()
        let sessionA: StoredSession = try XCTUnwrap(h.vault.current)
        let cookieB: StoredCookie = StoredCookie(name: "access_token", value: "renewed-token", domain: "hub.example.com", path: "/", expiresAt: nil, secure: true, httpOnly: true, hostOnly: true)
        let pinned: APIClient = h.api.pinned(to: sessionA)
        let client: DropClient = DropClient(api: pinned)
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
                // A 请求在途时，主窗核实并提交了 B：固定客户端的凭据被就地轮换。
                _ = try pinned.vault.replaceCookies(ifMatching: sessionA, with: [cookieB])
                return (Fixtures.json(401, ["statusCode": 401, "error": "auth_required", "message": "请先登录家庭账号"]), [])
            }
            return (HTTPResponse(status: 200), ["event: ready", "data: {}", ""])
        }
        let persistence: InMemoryLedgerPersistence = InMemoryLedgerPersistence(LedgerState(baselineDone: true))
        let first: DropSyncEngine = DropSyncEngine(client: client, configStore: h.store, persistence: persistence, allowRegistration: false, sleeper: { _ in throw CancellationError() })
        let firstUpdates: Box<[DropSyncUpdate]> = Box([])
        first.onUpdate = { update in firstUpdates.mutate { $0.append(update) } }
        await first.run()
        XCTAssertTrue(firstUpdates.value.contains(.unauthorized), "旧凭据的 401 让第一条订阅停止")

        // App 用当前凭据复核。
        let current: StoredSession = try XCTUnwrap(pinned.vault.current)
        XCTAssertEqual(current.cookies.map { $0.value }, ["renewed-token"])
        let check: SessionCheckResult = try await DesktopAuthClient(api: h.api.pinned(to: current)).checkSession()
        XCTAssertEqual(UnauthorizedRecheck.verdict(result: .success(check), expectedUserId: current.userId, attempt: 1), .resumeSync)

        // 复核通过：同一个客户端、同一份收件记录重新订阅。
        let second: DropSyncEngine = DropSyncEngine(client: client, configStore: h.store, persistence: persistence, allowRegistration: false, sleeper: { _ in throw CancellationError() })
        let secondUpdates: Box<[DropSyncUpdate]> = Box([])
        second.onUpdate = { update in secondUpdates.mutate { $0.append(update) } }
        await second.run()
        XCTAssertTrue(secondUpdates.value.contains(.state(.connected)), "复核通过后恢复实时收件")
        XCTAssertFalse(secondUpdates.value.contains(.unauthorized))
        let eventCookies: [String?] = h.transport.requests(path: "/api/drop/events").map { $0.header("Cookie") }
        XCTAssertEqual(eventCookies, ["access_token=session-token", "access_token=renewed-token"], "新订阅使用轮换后的凭据，任何时刻只有一条订阅")
        XCTAssertEqual(h.vault.current?.cookies.map { $0.value }, ["session-token"], "测试里钥匙串未被改动：轮换只发生在固定客户端")
    }

    // MARK: SessionVault.deleteStoredSession (R2-02 retry)

    func testDeleteFailureCanBeRetriedFromDisk() throws {
        let secure: InMemorySecureDataStore = InMemorySecureDataStore()
        let vault: SessionVault = SessionVault(store: secure)
        let a: StoredSession = session("a")
        try vault.save(a)
        secure.failNextDelete = .keychain("模拟钥匙串故障")
        XCTAssertThrowsError(try vault.clear(ifMatching: a))
        XCTAssertNotNil(try secure.read(), "第一次删除失败后磁盘上仍有条目")

        XCTAssertTrue(try vault.deleteStoredSession(matching: a))
        XCTAssertNil(try secure.read())
        XCTAssertFalse(try vault.deleteStoredSession(matching: a), "已删除时重试什么都不做")
    }

    func testRetryNeverDeletesALaterLogin() throws {
        let secure: InMemorySecureDataStore = InMemorySecureDataStore()
        let vault: SessionVault = SessionVault(store: secure)
        let a: StoredSession = session("a")
        try vault.save(a)
        secure.failNextDelete = .keychain("模拟钥匙串故障")
        XCTAssertThrowsError(try vault.clear(ifMatching: a))
        let later: StoredSession = session("new-login")
        try vault.save(later)
        XCTAssertFalse(try vault.deleteStoredSession(matching: a))
        XCTAssertEqual(vault.current, later)
        XCTAssertEqual(secure.deleteCount, 0)
    }

    // MARK: In-place credential rotation (R2-03)

    func testPinnedClientRotatesCredentialsInPlaceWithoutTouchingTheMainVault() throws {
        let mainStore: InMemorySecureDataStore = InMemorySecureDataStore()
        let mainVault: SessionVault = SessionVault(store: mainStore)
        let a: StoredSession = session("a")
        try mainVault.save(a)
        let api: APIClient = APIClient(transport: MockTransport(), vault: mainVault) { URL(string: "https://mikanhub.local") }
        let pinned: APIClient = api.pinned(to: a)
        XCTAssertEqual(try pinned.makeRequest("GET", "/api/drop/devices").value(forHTTPHeaderField: "Cookie"), "access_token=a")

        let rotated: StoredSession? = try pinned.vault.replaceCookies(ifMatching: a, with: [cookie("b")])
        XCTAssertEqual(rotated?.cookies, [cookie("b")])
        XCTAssertEqual(try pinned.makeRequest("GET", "/api/drop/devices").value(forHTTPHeaderField: "Cookie"), "access_token=b", "同一个客户端（同一个同步引擎）之后的请求改用新凭据")
        XCTAssertEqual(mainVault.current, a, "固定客户端的内存凭据与钥匙串互不影响")
        XCTAssertEqual(mainStore.writeCount, 1)

        let otherAccount: StoredSession = StoredSession(serverUrl: "https://mikanhub.local", cookies: [cookie("c")], userId: "u2")
        XCTAssertNil(try pinned.vault.replaceCookies(ifMatching: otherAccount, with: [cookie("c")]), "只能在同一场登录内轮换")
    }

    // MARK: Cancel-path staging cleanup (R2-05)

    func testCancelledDownloadStagingIsDiscardedOnceAndLeavesDownloadsAlone() throws {
        let root: URL = FileManager.default.temporaryDirectory.appendingPathComponent("mikanhub-cancel-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let downloads: URL = root.appendingPathComponent("Downloads", isDirectory: true)
        let staging: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "a.txt", destinationDirectory: downloads)
        let sentinel: URL = downloads.appendingPathComponent("a.txt")
        try Data("keep".utf8).write(to: sentinel)
        try Data("partial".utf8).write(to: staging.fileURL)

        XCTAssertNil(staging.discardReportingFailure())
        XCTAssertFalse(FileManager.default.fileExists(atPath: staging.directory.path))
        XCTAssertNil(staging.discardReportingFailure(), "取消回调与失败回调都到达时，第二次清理什么都不做")
        XCTAssertEqual(String(decoding: try Data(contentsOf: sentinel), as: UTF8.self), "keep")
    }
}
