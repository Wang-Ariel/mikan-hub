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

    func testInjectedThenReadBackCookieReconcilesAsUnchanged() throws {
        let s: StoredSession = session("a")
        let injected: [WebCookieRecord] = WebCookieBridge.recordsToInject(session: s, serverUrl: server, now: now)
        var readBack: [WebCookieRecord] = []
        for record in injected {
            let cookie: HTTPCookie = try XCTUnwrap(WebCookieBridge.httpCookie(for: record))
            var mapped: WebCookieRecord = WebCookieBridge.record(from: cookie)
            // WKHTTPCookieStore 会保留 HttpOnly；此处不依赖 HTTPCookie(properties:) 对 HttpOnly 键的解析细节。
            mapped.httpOnly = record.httpOnly
            readBack.append(mapped)
        }
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: readBack, serverUrl: server, now: now), .unchanged)
    }
}
