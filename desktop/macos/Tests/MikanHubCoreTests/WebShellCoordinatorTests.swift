import XCTest
@testable import MikanHubCore

/// 可暂停的 `/api/family/me` 核验替身：测试决定何时、以什么结果放行。
@MainActor
private final class PausableVerifier {
    private var continuation: CheckedContinuation<SessionCheckResult, Error>?
    private(set) var calls: Int = 0

    var isWaiting: Bool { continuation != nil }

    func verify(_ candidate: StoredSession) async throws -> SessionCheckResult {
        calls += 1
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<SessionCheckResult, Error>) in
            continuation = cont
        }
    }

    func release(_ result: SessionCheckResult) {
        let cont: CheckedContinuation<SessionCheckResult, Error>? = continuation
        continuation = nil
        cont?.resume(returning: result)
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

    @MainActor
    private func waitUntil(_ condition: @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        var spins: Int = 0
        while !condition() {
            spins += 1
            if spins > 10_000 {
                XCTFail("等待超时", file: file, line: line)
                return
            }
            await Task.yield()
        }
    }

    /// R2-01：核验挂起期间网页登出（Cookie 变化推进代次），旧核验结果放行后不得写回，这一轮必须作废。
    @MainActor
    func testRenewalVerifiedAfterAWebLogoutIsNeverCommitted() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]

        let flush: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: flush) }
        await waitUntil { verifier.isWaiting }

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
    func testStaleAccountChangeDoesNotEndTheSession() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        await waitUntil { verifier.isWaiting }
        _ = coordinator.noteChange()
        verifier.release(SessionCheckResult(authenticated: true, userId: "u2", displayName: nil))
        let outcome: WebShellFlushOutcome = await round.value
        XCTAssertEqual(outcome, .superseded)
        XCTAssertTrue(menu.ends.isEmpty)
        XCTAssertEqual(menu.current, a)
    }

    @MainActor
    func testCurrentRenewalOfTheSameUserIsCommitted() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)
        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        await waitUntil { verifier.isWaiting }
        verifier.release(SessionCheckResult(authenticated: true, userId: "u1", displayName: nil))
        let outcome: WebShellFlushOutcome = await round.value
        XCTAssertEqual(outcome, .synced)
        XCTAssertEqual(menu.commits, [[cookie("b")]])
        XCTAssertEqual(coordinator.baseline.cookies, [cookie("b")])
    }

    /// R2-02：换账号 / 登出时钥匙串删除失败必须作为失败传出，退出时询问用户。
    @MainActor
    func testKeychainDeleteFailureIsPropagatedNotReportedAsSynced() async {
        let a: StoredSession = session("a")
        let menu: FakeMenuBar = FakeMenuBar(current: a)
        menu.endFailure = "删除钥匙串会话失败：模拟故障"
        let verifier: PausableVerifier = PausableVerifier()
        let coordinator: WebShellCookieSyncCoordinator = makeCoordinator(menu: menu, verifier: verifier, baseline: a)

        menu.webCookies = [WebCookieBridge.record(from: cookie("b"))]
        let generation: UInt64 = coordinator.noteChange()
        let round: Task<WebShellFlushOutcome, Never> = Task { @MainActor in await coordinator.run(generation: generation) }
        await waitUntil { verifier.isWaiting }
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

    func testPendingCleanupAlwaysAsksBeforeQuit() {
        guard case .askUser(let text) = WebShellQuitPolicy.decision(after: .synced, pendingCleanup: "模拟故障") else {
            return XCTFail("仍有未清除的会话时不能静默退出")
        }
        XCTAssertTrue(text.contains("模拟故障"))
        XCTAssertEqual(WebShellQuitPolicy.decision(after: .synced, pendingCleanup: nil), .quit)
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
