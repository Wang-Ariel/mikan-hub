import XCTest
@testable import MikanHubCore

final class WebShellSessionSyncTests: XCTestCase {
    private let server: URL = URL(string: "https://mikanhub.local")!
    private let now: Date = Date(timeIntervalSince1970: 1_800_000_000)

    private func access(_ value: String) -> StoredCookie {
        StoredCookie(name: "access_token", value: value, domain: "mikanhub.local", path: "/", expiresAt: now.addingTimeInterval(3600), secure: true, httpOnly: true, hostOnly: true)
    }

    private func session(_ value: String, user: String = "u1") -> StoredSession {
        StoredSession(serverUrl: "https://mikanhub.local", cookies: [access(value)], userId: user, userDisplayName: "我", savedAt: now)
    }

    // MARK: SessionVault.replaceCookies

    func testReplaceCookiesWritesRenewalForSameLogin() throws {
        let secure: InMemorySecureDataStore = InMemorySecureDataStore()
        let vault: SessionVault = SessionVault(store: secure)
        let original: StoredSession = session("a")
        try vault.save(original)
        let later: Date = now.addingTimeInterval(60)

        let renewed: StoredSession? = try vault.replaceCookies(ifMatching: original, with: [access("b")], now: later)

        XCTAssertEqual(renewed?.cookies.map { $0.value }, ["b"])
        XCTAssertEqual(renewed?.userId, "u1")
        XCTAssertEqual(renewed?.userDisplayName, "我")
        XCTAssertEqual(renewed?.savedAt, later)
        XCTAssertEqual(vault.current?.cookies.map { $0.value }, ["b"])
        XCTAssertEqual(secure.writeCount, 2)
        guard case let .loaded(reloaded) = SessionVault(store: secure).load(expectedServerUrl: "https://mikanhub.local", now: now) else {
            return XCTFail("续期后的会话应已写入安全存储")
        }
        XCTAssertEqual(reloaded.cookies.map { $0.value }, ["b"])
    }

    func testReplaceCookiesIgnoresStaleBaseline() throws {
        let secure: InMemorySecureDataStore = InMemorySecureDataStore()
        let vault: SessionVault = SessionVault(store: secure)
        try vault.save(session("new-login"))

        let stale: StoredSession? = try vault.replaceCookies(ifMatching: session("old-login"), with: [access("x")], now: now)
        XCTAssertNil(stale, "钥匙串里已是另一场登录时不得覆盖")
        let otherUser: StoredSession? = try vault.replaceCookies(ifMatching: session("new-login", user: "u2"), with: [access("x")], now: now)
        XCTAssertNil(otherUser)
        XCTAssertEqual(vault.current?.cookies.map { $0.value }, ["new-login"])
        XCTAssertEqual(secure.writeCount, 1)
    }

    func testReplaceCookiesRejectsEmptyAndClearedSession() throws {
        let secure: InMemorySecureDataStore = InMemorySecureDataStore()
        let vault: SessionVault = SessionVault(store: secure)
        let original: StoredSession = session("a")
        try vault.save(original)
        let empty: StoredSession? = try vault.replaceCookies(ifMatching: original, with: [], now: now)
        XCTAssertNil(empty, "空 Cookie 不是续期，登出必须走 clear(ifMatching:)")
        XCTAssertEqual(vault.current?.cookies.map { $0.value }, ["a"])

        try vault.clear()
        let afterLogout: StoredSession? = try vault.replaceCookies(ifMatching: original, with: [access("b")], now: now)
        XCTAssertNil(afterLogout, "已退出登录后 WebView 的续期不得复活会话")
        XCTAssertNil(vault.current)
    }

    func testReplaceCookiesWriteFailureIsThrownAndKeepsOldSession() throws {
        let secure: InMemorySecureDataStore = InMemorySecureDataStore()
        let vault: SessionVault = SessionVault(store: secure)
        let original: StoredSession = session("a")
        try vault.save(original)
        secure.failNextWrite = MikanHubError.keychain("写入失败")
        XCTAssertThrowsError(try vault.replaceCookies(ifMatching: original, with: [access("b")], now: now))
        XCTAssertEqual(vault.current?.cookies.map { $0.value }, ["a"])
    }

    // MARK: HTTPCookie <-> WebCookieRecord

    func testRecordFromWebKitHostOnlyCookie() throws {
        let url: URL = URL(string: "https://mikanhub.local/")!
        let cookies: [HTTPCookie] = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": "access_token=abc; Path=/; Secure; HttpOnly"], for: url)
        let cookie: HTTPCookie = try XCTUnwrap(cookies.first)
        let record: WebCookieRecord = WebCookieBridge.record(from: cookie)
        XCTAssertEqual(record.name, "access_token")
        XCTAssertEqual(record.value, "abc")
        XCTAssertEqual(record.domain, "mikanhub.local")
        XCTAssertTrue(record.hostOnly)
        XCTAssertTrue(record.secure)
        XCTAssertTrue(record.httpOnly)
        XCTAssertEqual(record.path, "/")
    }

    func testRecordFromWebKitDomainCookie() throws {
        let url: URL = URL(string: "https://www.mikanhub.local/")!
        let cookies: [HTTPCookie] = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": "pref=1; Domain=mikanhub.local; Path=/"], for: url)
        let cookie: HTTPCookie = try XCTUnwrap(cookies.first)
        let record: WebCookieRecord = WebCookieBridge.record(from: cookie)
        XCTAssertEqual(record.domain, "mikanhub.local")
        XCTAssertFalse(record.hostOnly)
        XCTAssertFalse(record.secure)
    }

    func testHTTPCookieForInjectionKeepsIdentity() throws {
        let record: WebCookieRecord = WebCookieBridge.record(from: access("a"))
        let cookie: HTTPCookie = try XCTUnwrap(WebCookieBridge.httpCookie(for: record))
        XCTAssertEqual(cookie.name, "access_token")
        XCTAssertEqual(cookie.value, "a")
        XCTAssertEqual(cookie.domain, "mikanhub.local")
        XCTAssertEqual(cookie.path, "/")
        XCTAssertTrue(cookie.isSecure)
        let back: WebCookieRecord = WebCookieBridge.record(from: cookie)
        XCTAssertEqual(back.domain, "mikanhub.local")
        XCTAssertTrue(back.hostOnly)
    }

    /// 真实往返：注入用的 HTTPCookie 必须保留 HttpOnly；主窗启动时也按同样的读回结果核验注入是否成功。
    func testInjectedCookieKeepsHttpOnlyAndReconcilesAsUnchanged() throws {
        let s: StoredSession = session("a")
        let injected: [WebCookieRecord] = WebCookieBridge.recordsToInject(session: s, serverUrl: server, now: now)
        XCTAssertEqual(injected.count, 1)
        var readBack: [WebCookieRecord] = []
        for record in injected {
            let cookie: HTTPCookie = try XCTUnwrap(WebCookieBridge.httpCookie(for: record))
            XCTAssertTrue(cookie.isHTTPOnly, "注入的会话 Cookie 必须是 HttpOnly")
            XCTAssertTrue(cookie.isSecure)
            readBack.append(WebCookieBridge.record(from: cookie))
        }
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: readBack, serverUrl: server, now: now), .unchanged)
    }

    /// 同一份 HTTPCookie 的 properties 里，HttpOnly 正是以 "HttpOnly" 键出现（注入时使用的键名）。
    func testHttpOnlyPropertyKeyMatchesFoundationRepresentation() throws {
        let cookies: [HTTPCookie] = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": "access_token=abc; Path=/; Secure; HttpOnly"], for: server)
        let parsed: HTTPCookie = try XCTUnwrap(cookies.first)
        let props: [HTTPCookiePropertyKey: Any] = try XCTUnwrap(parsed.properties)
        XCTAssertNotNil(props[HTTPCookiePropertyKey("HttpOnly")])
        let rebuilt: HTTPCookie = try XCTUnwrap(HTTPCookie(properties: props))
        XCTAssertTrue(rebuilt.isHTTPOnly)
    }

    // MARK: Renewal identity (GET /api/family/me)

    func testRenewalCommitsOnlyForTheSameUser() {
        let baseline: StoredSession = session("a", user: "u1")
        XCTAssertEqual(WebShellRenewal.verdict(baseline: baseline, check: SessionCheckResult(authenticated: true, userId: "u1", displayName: "我")), .commit)
        XCTAssertEqual(WebShellRenewal.verdict(baseline: baseline, check: SessionCheckResult(authenticated: true, userId: "u2", displayName: "别人")), .accountChanged)
        XCTAssertEqual(WebShellRenewal.verdict(baseline: baseline, check: SessionCheckResult(authenticated: false, userId: nil, displayName: nil)), .signedOut)
        XCTAssertEqual(WebShellRenewal.verdict(baseline: baseline, check: SessionCheckResult(authenticated: true, userId: nil, displayName: nil)), .unverifiable)
        let anonymous: StoredSession = StoredSession(serverUrl: "https://mikanhub.local", cookies: [access("a")], userId: nil)
        XCTAssertEqual(WebShellRenewal.verdict(baseline: anonymous, check: SessionCheckResult(authenticated: true, userId: "u1", displayName: nil)), .unverifiable)
    }

    // MARK: Stale credentials after renewal

    func testOld401DoesNotEndRenewedSession() {
        let old: StoredSession = session("a")
        let renewed: StoredSession = session("b")
        XCTAssertFalse(SessionCredentialPolicy.unauthorizedEndsSession(failed: old, current: renewed), "续期前的旧请求晚到的 401 不能清掉新会话")
        XCTAssertTrue(SessionCredentialPolicy.unauthorizedEndsSession(failed: renewed, current: renewed))
        XCTAssertFalse(SessionCredentialPolicy.unauthorizedEndsSession(failed: renewed, current: nil))
        XCTAssertTrue(SessionCredentialPolicy.unauthorizedEndsSession(failed: nil, current: renewed))
    }

    func testPinnedClientAfterRenewalSendsNewCookie() throws {
        let api: APIClient = APIClient(transport: MockTransport(), vault: SessionVault(store: InMemorySecureDataStore())) { nil }
        let renewed: StoredSession = StoredSession(serverUrl: "https://mikanhub.local", cookies: [StoredCookie(name: "access_token", value: "b", domain: "mikanhub.local", secure: true)], userId: "u1")
        let request: URLRequest = try api.pinned(to: renewed).makeRequest("GET", "/api/drop/devices")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "access_token=b")
    }

    // MARK: Sync ordering and quit

    func testSequencerDropsOutOfOrderResults() {
        var sequencer: WebCookieSyncSequencer = WebCookieSyncSequencer()
        let first: UInt64 = sequencer.next()
        let second: UInt64 = sequencer.next()
        XCTAssertFalse(sequencer.isCurrent(first), "挂起期间被取消的旧读取结果必须丢弃")
        XCTAssertTrue(sequencer.isCurrent(second))
        let flush: UInt64 = sequencer.next()
        XCTAssertFalse(sequencer.isCurrent(second))
        XCTAssertTrue(sequencer.isCurrent(flush))
    }

    func testQuitOnlyProceedsSilentlyAfterConfirmedSync() {
        XCTAssertEqual(WebShellQuitPolicy.decision(after: .synced), .quit)
        guard case .askUser(let text) = WebShellQuitPolicy.decision(after: .failed("钥匙串写入失败")) else {
            return XCTFail("同步失败时必须询问用户，不能静默退出")
        }
        XCTAssertTrue(text.contains("钥匙串写入失败"))
        guard case .askUser = WebShellQuitPolicy.decision(after: .superseded) else {
            return XCTFail("状态仍在变化时必须询问用户")
        }
    }
}
