import XCTest
@testable import MikanHubCore

final class WebShellCookieBridgeTests: XCTestCase {
    private let server: URL = URL(string: "https://mikanhub.local")!
    private let now: Date = Date(timeIntervalSince1970: 1_800_000_000)

    private func session(_ cookies: [StoredCookie]) -> StoredSession {
        StoredSession(serverUrl: "https://mikanhub.local", cookies: cookies, userId: "u1")
    }

    private func access(_ value: String, expires: Date? = nil) -> StoredCookie {
        StoredCookie(name: "access_token", value: value, domain: "mikanhub.local", path: "/", expiresAt: expires, secure: true, httpOnly: true, hostOnly: true)
    }

    func testInjectOnlySameOriginUnexpiredCookies() {
        let foreign: StoredCookie = StoredCookie(name: "tracker", value: "x", domain: "example.com")
        let expired: StoredCookie = StoredCookie(name: "refresh_token", value: "r", domain: "mikanhub.local", expiresAt: now.addingTimeInterval(-1), secure: true)
        let records: [WebCookieRecord] = WebCookieBridge.recordsToInject(session: session([access("a"), foreign, expired]), serverUrl: server, now: now)
        XCTAssertEqual(records.map { $0.name }, ["access_token"])
    }

    func testInjectNothingForSessionOfOtherServer() {
        let other: StoredSession = StoredSession(serverUrl: "https://example.com", cookies: [access("a")])
        XCTAssertTrue(WebCookieBridge.recordsToInject(session: other, serverUrl: server, now: now).isEmpty)
    }

    func testHttpCookiePropertiesHostOnlyAndHttpOnly() {
        let props: [HTTPCookiePropertyKey: Any] = WebCookieBridge.httpCookieProperties(for: WebCookieBridge.record(from: access("a")))
        XCTAssertEqual(props[.domain] as? String, "mikanhub.local")
        XCTAssertEqual(props[HTTPCookiePropertyKey("HttpOnly")] as? String, "TRUE")
        XCTAssertEqual(props[.secure] as? String, "TRUE")
        var domainCookie: WebCookieRecord = WebCookieBridge.record(from: access("a"))
        domainCookie.hostOnly = false
        let domainProps: [HTTPCookiePropertyKey: Any] = WebCookieBridge.httpCookieProperties(for: domainCookie)
        XCTAssertEqual(domainProps[.domain] as? String, ".mikanhub.local")
    }

    func testWebKitDomainParsing() {
        let r: WebCookieRecord = WebCookieRecord(name: "n", value: "v", webKitDomain: ".MikanHub.local", path: "", expiresAt: nil, secure: false, httpOnly: false, sameSite: nil)
        XCTAssertEqual(r.domain, "mikanhub.local")
        XCTAssertFalse(r.hostOnly)
        XCTAssertEqual(r.path, "/")
    }

    func testReconcileUnchangedRenewedLoggedOut() {
        let s: StoredSession = session([access("a", expires: now.addingTimeInterval(3600))])
        let same: WebCookieRecord = WebCookieBridge.record(from: access("a", expires: now.addingTimeInterval(3600.4)))
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: [same], serverUrl: server, now: now), .unchanged)

        let renewed: WebCookieRecord = WebCookieBridge.record(from: access("b", expires: now.addingTimeInterval(7200)))
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: [renewed], serverUrl: server, now: now), .renewed([access("b", expires: now.addingTimeInterval(7200))]))

        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: [], serverUrl: server, now: now), .loggedOut)
    }

    func testThirdPartyCookieNeverWrittenBack() {
        let s: StoredSession = session([access("a")])
        let thirdParty: WebCookieRecord = WebCookieRecord(name: "access_token", value: "evil", domain: "example.com", secure: true)
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: [thirdParty], serverUrl: server, now: now), .loggedOut)
        let extra: WebCookieRecord = WebCookieRecord(name: "tracker", value: "t", domain: "mikanhub.local", secure: true)
        let kept: WebCookieRecord = WebCookieBridge.record(from: access("a"))
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: [kept, extra], serverUrl: server, now: now), .unchanged)
    }

    // MARK: Strict scope / protection (review M02)

    func testParentDomainCopyOfSessionCookieIsRejected() {
        let s: StoredSession = session([access("a")])
        let widened: WebCookieRecord = WebCookieRecord(name: "access_token", value: "evil", domain: "local", secure: true, httpOnly: true, hostOnly: false)
        guard case .rejected = WebCookieBridge.reconcile(session: s, webCookies: [widened], serverUrl: server, now: now) else {
            return XCTFail("作用域扩大到父域的同名 Cookie 不得写回")
        }
    }

    func testAmbiguousSameNameCookiesAreRejected() {
        let s: StoredSession = session([access("a")])
        let exact: WebCookieRecord = WebCookieBridge.record(from: access("b"))
        let widened: WebCookieRecord = WebCookieRecord(name: "access_token", value: "c", domain: "local", secure: true, httpOnly: true, hostOnly: false)
        guard case .rejected = WebCookieBridge.reconcile(session: s, webCookies: [exact, widened], serverUrl: server, now: now) else {
            return XCTFail("同名多份时无法确定哪份是会话，必须拒绝")
        }
    }

    func testProtectionDowngradeScopeChangeAndEmptyValueAreRejected() {
        let s: StoredSession = session([access("a")])
        var noHttpOnly: WebCookieRecord = WebCookieBridge.record(from: access("b"))
        noHttpOnly.httpOnly = false
        var noSecure: WebCookieRecord = WebCookieBridge.record(from: access("b"))
        noSecure.secure = false
        let empty: WebCookieRecord = WebCookieBridge.record(from: access(""))
        let candidates: [WebCookieRecord] = [noHttpOnly, noSecure, empty]
        for record in candidates {
            guard case .rejected = WebCookieBridge.reconcile(session: s, webCookies: [record], serverUrl: server, now: now) else {
                return XCTFail("属性降级或空值都不得写回：\(record)")
            }
        }
    }

    func testExactScopeRenewalStillAccepted() {
        let s: StoredSession = session([access("a")])
        let renewed: WebCookieRecord = WebCookieBridge.record(from: access("b"))
        XCTAssertEqual(WebCookieBridge.reconcile(session: s, webCookies: [renewed], serverUrl: server, now: now), .renewed([access("b")]))
    }
}
