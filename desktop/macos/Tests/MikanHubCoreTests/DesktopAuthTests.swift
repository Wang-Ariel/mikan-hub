import Foundation
@testable import MikanHubCore
import XCTest

final class DesktopAuthTests: XCTestCase {
    private let pairId = String(repeating: "p", count: 43)

    private func startResponse(authorizeUrl: String? = nil, expiresAt: Int64? = nil) -> HTTPResponse {
        Fixtures.json(201, [
            "pairId": pairId,
            "authorizeUrl": authorizeUrl ?? "/desktop-auth?pair=\(pairId)",
            "expiresAt": expiresAt ?? Int64(Date().addingTimeInterval(300).timeIntervalSince1970 * 1000),
            "pollIntervalMs": 2000,
        ])
    }

    func testStartSendsContractFieldsWithoutSessionCookie() async throws {
        let h = Harness(signedIn: true)
        h.transport.handler = { _ in self.startResponse() }
        let client = DesktopAuthClient(api: h.api)
        let start = try await client.start(deviceName: "  我的 MacBook  ")

        let req = try XCTUnwrap(h.transport.requests(path: "/api/desktop/auth/start").first)
        XCTAssertEqual(req.method, "POST")
        XCTAssertEqual(req.header("Content-Type"), "application/json")
        XCTAssertNil(req.header("Cookie"), "发起登录不能携带旧会话")
        XCTAssertNil(req.header("Origin"), "原生客户端不发送 Origin")
        let body = req.json
        XCTAssertEqual(body["platform"] as? String, "mac")
        XCTAssertEqual(body["deviceName"] as? String, "我的 MacBook")
        XCTAssertEqual(body["codeChallengeMethod"] as? String, "S256")
        let challenge = try XCTUnwrap(body["codeChallenge"] as? String)
        XCTAssertEqual(PKCE.challenge(for: start.codeVerifier), challenge, "challenge 必须由本次 verifier 计算得出")

        XCTAssertEqual(start.pairId, pairId)
        XCTAssertEqual(start.authorizeURL.absoluteString, "https://hub.example.com/desktop-auth?pair=\(pairId)")
        XCTAssertEqual(start.pollInterval, 2, accuracy: 0.001)
    }

    func testAuthorizeURLMustBeSameOrigin() {
        let base = URL(string: "https://hub.example.com")!
        XCTAssertNoThrow(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "/desktop-auth?pair=x"))
        XCTAssertNoThrow(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "https://hub.example.com:443/desktop-auth"))
        XCTAssertThrowsError(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "https://evil.example.com/desktop-auth"))
        XCTAssertThrowsError(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "//evil.example.com/desktop-auth"))
        XCTAssertThrowsError(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "http://hub.example.com/desktop-auth"), "降级到 http 视为不同源")
        XCTAssertThrowsError(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "javascript:alert(1)"))
        XCTAssertThrowsError(try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: "https://hub.example.com:8443/x"))
    }

    func testStartRejectsCrossOriginAuthorizeUrlFromServer() async {
        let h = Harness(signedIn: false)
        h.transport.handler = { _ in self.startResponse(authorizeUrl: "https://evil.example.com/phish") }
        await assertThrowsAsync(try await DesktopAuthClient(api: h.api).start(deviceName: "Mac"))
    }

    func testStartSurfacesServerErrorMessage() async {
        let h = Harness(signedIn: false)
        h.transport.handler = { _ in Fixtures.json(429, ["statusCode": 429, "error": "too_many_pending", "message": "登录请求过多，请稍后再试"]) }
        await assertThrowsAsync(try await DesktopAuthClient(api: h.api).start(deviceName: "Mac")) { error in
            XCTAssertEqual((error as? MikanHubError)?.errorDescription, "登录请求过多，请稍后再试")
            XCTAssertEqual((error as? MikanHubError)?.httpStatus, 429)
        }
    }

    private func makeStart(expires: Date = Date().addingTimeInterval(300)) -> DesktopAuthStart {
        DesktopAuthStart(pairId: pairId, authorizeURL: URL(string: "https://hub.example.com/desktop-auth")!, expiresAt: expires, pollInterval: 1, codeVerifier: String(repeating: "v", count: 43))
    }

    func testPollStatesAndApprovedSessionIsSavedToVault() async throws {
        let h = Harness(signedIn: false)
        var statuses = ["pending", "denied", "expired"]
        h.transport.handler = { _ in Fixtures.json(200, ["status": statuses.removeFirst()]) }
        let client = DesktopAuthClient(api: h.api)
        let s = makeStart()
        let pending = try await client.pollOnce(s)
        XCTAssertEqual(pending.status, .pending)
        let denied = try await client.pollOnce(s)
        XCTAssertEqual(denied.status, .denied)
        let expired = try await client.pollOnce(s)
        XCTAssertEqual(expired.status, .expired)
        let pollReq = try XCTUnwrap(h.transport.requests(path: "/api/desktop/auth/poll").first)
        XCTAssertEqual(pollReq.json["pairId"] as? String, pairId)
        XCTAssertEqual(pollReq.json["codeVerifier"] as? String, String(repeating: "v", count: 43))
        XCTAssertNil(pollReq.header("Cookie"))
        XCTAssertFalse(h.vault.hasSession)

        h.transport.handler = { _ in
            Fixtures.json(200, ["status": "approved", "user": ["id": Fixtures.meId, "name": "我", "email": "me@example.com"]],
                          setCookie: ["access_token=jwt-value; Max-Age=2592000; Path=/; Expires=Sat, 30 Jan 2027 00:00:00 GMT; HttpOnly; SameSite=Lax"])
        }
        let approved = try await client.pollOnce(s)
        XCTAssertEqual(approved.status, .approved)
        XCTAssertEqual(approved.userDisplayName, "我")
        XCTAssertEqual(h.vault.current?.userId, Fixtures.meId)
        XCTAssertEqual(h.vault.current?.serverUrl, Fixtures.server)
        XCTAssertEqual(h.vault.cookieHeader(for: URL(string: "https://hub.example.com/api/drop/devices")!), "access_token=jwt-value")
        XCTAssertEqual(h.secure.writeCount, 1, "会话只写入安全存储（Keychain）")
    }

    func testApprovedWithoutCookieOrUnknownStatusIsRejected() async {
        let h = Harness(signedIn: false)
        let client = DesktopAuthClient(api: h.api)
        h.transport.handler = { _ in Fixtures.json(200, ["status": "approved", "user": ["id": "x", "name": "y"]]) }
        await assertThrowsAsync(try await client.pollOnce(self.makeStart()))
        h.transport.handler = { _ in Fixtures.json(200, ["status": "ok"]) }
        await assertThrowsAsync(try await client.pollOnce(self.makeStart()))
        h.transport.handler = { _ in Fixtures.json(200, [String: Any]()) }
        await assertThrowsAsync(try await client.pollOnce(self.makeStart()))
        XCTAssertFalse(h.vault.hasSession, "任何异常状态都不得建立登录态")
    }

    func testPollRejectsInvalidVerifierAsError() async {
        let h = Harness(signedIn: false)
        h.transport.handler = { _ in Fixtures.json(400, ["statusCode": 400, "error": "invalid_code_verifier", "message": "codeVerifier 与 codeChallenge 不匹配"]) }
        await assertThrowsAsync(try await DesktopAuthClient(api: h.api).pollOnce(self.makeStart())) { error in
            guard case let .api(status, code, _) = error as? MikanHubError else { return XCTFail("应为 api 错误") }
            XCTAssertEqual(status, 400)
            XCTAssertEqual(code, "invalid_code_verifier")
        }
    }

    func testWaitForApprovalPollsUntilDecisionUsingServerInterval() async throws {
        let h = Harness(signedIn: false)
        var count = 0
        h.transport.handler = { _ in
            count += 1
            if count < 3 { return Fixtures.json(200, ["status": "pending"]) }
            return Fixtures.json(200, ["status": "denied"])
        }
        let client = DesktopAuthClient(api: h.api)
        var slept: [TimeInterval] = []
        client.sleeper = { slept.append($0) }
        var updates: [DesktopAuthPollStatus] = []
        let result = try await client.waitForApproval(makeStart()) { updates.append($0.status) }
        XCTAssertEqual(result.status, .denied)
        XCTAssertEqual(updates, [.pending, .pending, .denied])
        XCTAssertEqual(slept, [1, 1])
    }

    func testWaitForApprovalTimesOutWithoutPollingAfterExpiry() async throws {
        let h = Harness(signedIn: false)
        h.transport.handler = { _ in Fixtures.json(200, ["status": "pending"]) }
        let client = DesktopAuthClient(api: h.api)
        let result = try await client.waitForApproval(makeStart(expires: Date().addingTimeInterval(-1)))
        XCTAssertEqual(result.status, .expired)
        XCTAssertTrue(h.transport.requests.isEmpty)
    }

    func testLogoutFallsBackAndAlwaysClearsLocalSession() async throws {
        let h = Harness(signedIn: true)
        h.transport.handler = { r in
            r.path == "/api/desktop/auth/logout" ? HTTPResponse(status: 404) : HTTPResponse(status: 200)
        }
        try await DesktopAuthClient(api: h.api).logout()
        XCTAssertEqual(h.transport.requests.map(\.path), ["/api/desktop/auth/logout", "/api/auth/logout"])
        XCTAssertEqual(h.transport.requests.first?.header("Cookie"), "access_token=session-token")
        XCTAssertFalse(h.vault.hasSession)
        XCTAssertEqual(h.secure.deleteCount, 1)

        let offline = Harness(signedIn: true)
        offline.transport.handler = { _ in throw URLError(.notConnectedToInternet) }
        try await DesktopAuthClient(api: offline.api).logout()
        XCTAssertFalse(offline.vault.hasSession, "网络不可达也必须清除本地会话")
    }

    func testLogoutReportsKeychainDeletionFailure() async {
        let h = Harness(signedIn: true)
        h.transport.handler = { _ in HTTPResponse(status: 200) }
        h.secure.failNextDelete = .keychain("模拟失败")
        await assertThrowsAsync(try await DesktopAuthClient(api: h.api).logout())
    }

    func testCheckSessionReadsFamilyMe() async throws {
        let h = Harness(signedIn: true)
        h.transport.handler = { r in
            XCTAssertEqual(r.path, "/api/family/me")
            return Fixtures.json(200, ["authenticated": true, "user": ["id": Fixtures.meId, "displayName": "我"]])
        }
        let result = try await DesktopAuthClient(api: h.api).checkSession()
        XCTAssertTrue(result.authenticated)
        XCTAssertEqual(result.displayName, "我")
    }
}
