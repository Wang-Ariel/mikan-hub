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
        XCTAssertEqual(start.serverKey, Fixtures.server, "授权绑定发起时的服务器")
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
        DesktopAuthStart(pairId: pairId, authorizeURL: URL(string: "https://hub.example.com/desktop-auth")!, expiresAt: expires, pollInterval: 1, codeVerifier: String(repeating: "v", count: 43), serverKey: Fixtures.server)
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
        XCTAssertFalse(h.vault.hasSession, "轮询本身绝不写钥匙串：由调用方核实授权仍是最新一次后再提交")
        XCTAssertEqual(h.secure.writeCount, 0)
        let session = try XCTUnwrap(approved.session)
        XCTAssertEqual(session.userId, Fixtures.meId)
        XCTAssertEqual(session.serverUrl, Fixtures.server)
        XCTAssertFalse(try h.vault.save(session, if: { false }), "授权已被新的尝试取代：不提交")
        XCTAssertFalse(h.vault.hasSession)
        XCTAssertTrue(try h.vault.save(session, if: { true }))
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
        let slept = Box<[TimeInterval]>([])
        let client = DesktopAuthClient(api: h.api, sleeper: { seconds in slept.mutate { $0.append(seconds) } })
        var updates: [DesktopAuthPollStatus] = []
        let result = try await client.waitForApproval(makeStart()) { updates.append($0.status) }
        XCTAssertEqual(result.status, .denied)
        XCTAssertEqual(updates, [.pending, .pending, .denied])
        XCTAssertEqual(slept.value, [1, 1])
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
    // MARK: 会话 Cookie 严格校验 & 授权绑定服务器

    private func approved(_ setCookie: [String], user: [String: Any] = ["id": Fixtures.meId, "name": "我"]) -> HTTPResponse {
        Fixtures.json(200, ["status": "approved", "user": user], setCookie: setCookie)
    }

    func testApprovedRequiresHttpOnlyAccessTokenAndStoresOnlyIt() async throws {
        let h = Harness(signedIn: false)
        let client = DesktopAuthClient(api: h.api)
        let cases: [[String]] = [
            ["access_token=abc; Path=/; SameSite=Lax"],                       // 缺 HttpOnly
            ["other=1; Path=/; HttpOnly"],                                    // 没有 access_token
            ["access_token=; Path=/; HttpOnly"],                              // 空值
            ["access_token=abc; Path=/; HttpOnly; Max-Age=0"],                // 已过期
            ["access_token=abc; Path=/api/other; HttpOnly"],                  // 作用域不覆盖 API
            ["access_token=abc; Path=/; HttpOnly; Domain=evil.example.net"],  // 外域（parse 直接丢弃）
        ]
        for headers in cases {
            h.transport.handler = { _ in self.approved(headers) }
            await assertThrowsAsync(try await client.pollOnce(self.makeStart())) { error in
                XCTAssertNotNil((error as? MikanHubError)?.errorDescription, "\(headers)")
            }
            XCTAssertFalse(h.vault.hasSession, "无效会话 Cookie 绝不落入钥匙串：\(headers)")
        }

        h.transport.handler = { _ in self.approved(["tracking=1; Path=/", "access_token=good; Path=/; HttpOnly; SameSite=Lax"]) }
        let result = try await client.pollOnce(makeStart())
        XCTAssertEqual(result.status, .approved)
        XCTAssertEqual(result.session?.cookies.map(\.name), ["access_token"], "只保存会话 Cookie，不顺带收下其他 Cookie")
        XCTAssertEqual(result.session?.serverUrl, Fixtures.server)
        XCTAssertEqual(result.session?.userId, Fixtures.meId)
    }

    func testApprovedWithoutUserIdIsRejected() async {
        let h = Harness(signedIn: false)
        h.transport.handler = { _ in self.approved(["access_token=good; Path=/; HttpOnly"], user: ["name": "我"]) }
        await assertThrowsAsync(try await DesktopAuthClient(api: h.api).pollOnce(self.makeStart()))
        XCTAssertFalse(h.vault.hasSession)
    }

    func testPollIsVoidedWhenServerChangedDuringAuthorization() async throws {
        let h = Harness(signedIn: false)
        h.transport.handler = { _ in self.approved(["access_token=good; Path=/; HttpOnly"]) }
        let client = DesktopAuthClient(api: h.api)
        let start = makeStart()
        try h.store.update { $0.serverUrl = "https://other.example.com" }
        await assertThrowsAsync(try await client.pollOnce(start)) { error in
            XCTAssertTrue((error as? MikanHubError)?.errorDescription?.contains("作废") == true)
        }
        XCTAssertTrue(h.transport.requests.isEmpty, "服务器已变更时不再向任何服务器轮询")
        XCTAssertFalse(h.vault.hasSession)
    }

    func testValidatedSessionCookiesRejectsForeignOrigin() {
        let base = URL(string: "https://hub.example.com")!
        let foreign = URL(string: "https://other.example.com/api/desktop/auth/poll")!
        XCTAssertThrowsError(try DesktopAuthClient.validatedSessionCookies(["access_token=a; Path=/; HttpOnly"], requestURL: foreign, base: base, now: Date()))
        let plain = URL(string: "http://hub.example.com/api/desktop/auth/poll")!
        XCTAssertThrowsError(try DesktopAuthClient.validatedSessionCookies(["access_token=a; Path=/; HttpOnly"], requestURL: plain, base: base, now: Date()), "https 授权不接受 http 响应")
    }
    // MARK: 退出与钥匙串的原子化

    func testStaleLogoutNeverClearsANewerLogin() throws {
        let h = Harness(signedIn: true)
        let old = try XCTUnwrap(h.vault.current)
        let fresh = StoredSession(serverUrl: Fixtures.server, cookies: [StoredCookie(name: "access_token", value: "new-login", domain: "hub.example.com")], userId: Fixtures.momId)
        try h.vault.save(fresh)
        XCTAssertFalse(try h.vault.clear(ifMatching: old), "旧的退出 / 401 晚到：不删新登录")
        XCTAssertEqual(h.vault.current?.userId, Fixtures.momId)
        XCTAssertTrue(try h.vault.clear(ifMatching: fresh))
        XCTAssertFalse(h.vault.hasSession)
    }

    func testRevokeUsesPinnedSnapshotAndNeverTouchesVault() async throws {
        let h = Harness(signedIn: true)
        let old = try XCTUnwrap(h.vault.current)
        h.transport.handler = { _ in HTTPResponse(status: 200) }
        let fresh = StoredSession(serverUrl: Fixtures.server, cookies: [StoredCookie(name: "access_token", value: "new-login", domain: "hub.example.com")], userId: Fixtures.momId)
        try h.vault.save(fresh)
        await DesktopAuthClient(api: h.api).revoke(old)
        XCTAssertEqual(h.transport.requests.first?.header("Cookie"), "access_token=session-token", "注销请求只带旧会话的 Cookie")
        XCTAssertEqual(h.vault.current?.userId, Fixtures.momId, "注销旧会话不影响新登录")
    }

    func testPinnedClientKeepsOriginalSessionAfterAccountSwitch() async throws {
        let h = Harness(signedIn: true)
        let old = try XCTUnwrap(h.vault.current)
        let pinned = h.api.pinned(to: old)
        try h.vault.save(StoredSession(serverUrl: "https://other.example.com", cookies: [StoredCookie(name: "access_token", value: "other", domain: "other.example.com")], userId: Fixtures.momId))
        try h.store.update { $0.serverUrl = "https://other.example.com" }
        let req = try pinned.makeRequest("GET", "/api/drop/devices")
        XCTAssertEqual(req.url?.host, "hub.example.com", "在途请求仍发往发起时的服务器")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "access_token=session-token", "绝不换用新账号的 Cookie")
    }
}
