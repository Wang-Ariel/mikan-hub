import Foundation
@testable import MikanHubCore
import XCTest
#if canImport(Security)
import Security
#endif

final class SecurityAndConfigTests: XCTestCase {
    // MARK: SHA-256 / PKCE

    func testSHA256KnownVectors() {
        XCTAssertEqual(SHA256Digest.hex([]), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        XCTAssertEqual(SHA256Digest.hex(Array("abc".utf8)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(
            SHA256Digest.hex(Array("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq".utf8)),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        )
        // 跨越多个 64 字节分组
        XCTAssertEqual(
            SHA256Digest.hex(Array(String(repeating: "a", count: 1000).utf8)),
            "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"
        )
    }

    func testPKCEMatchesRFC7636AppendixB() {
        XCTAssertEqual(PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    func testGeneratedPKCEPairSatisfiesServerRegexes() {
        let pair = PKCE.makeS256()
        // desktop-auth.js：VERIFIER_RE = ^[A-Za-z0-9._~-]{43,128}$，CHALLENGE_RE = ^[A-Za-z0-9_-]{43}$
        XCTAssertNotNil(pair.codeVerifier.range(of: "^[A-Za-z0-9._~-]{43,128}$", options: .regularExpression))
        XCTAssertNotNil(pair.codeChallenge.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression))
        XCTAssertEqual(PKCE.challenge(for: pair.codeVerifier), pair.codeChallenge)
        XCTAssertNotEqual(PKCE.makeS256().codeVerifier, pair.codeVerifier)
    }

    func testBase64URLHasNoPaddingOrUnsafeChars() {
        let s = Base64URL.encode([0xFB, 0xFF, 0xFE, 0x00])
        XCTAssertFalse(s.contains("="))
        XCTAssertFalse(s.contains("+"))
        XCTAssertFalse(s.contains("/"))
        XCTAssertEqual(s, "-__-AA")
    }

    // MARK: Config

    func testNormalizeServerUrl() throws {
        XCTAssertEqual(try AppConfig.normalizeServerUrl("hub.example.com"), "https://hub.example.com")
        XCTAssertEqual(try AppConfig.normalizeServerUrl("  HTTPS://Hub.Example.com/// "), "https://hub.example.com")
        XCTAssertEqual(try AppConfig.normalizeServerUrl("http://mikanhub.local:8080/hub/?x=1#frag"), "http://mikanhub.local:8080/hub")
        XCTAssertThrowsError(try AppConfig.normalizeServerUrl(""))
        XCTAssertThrowsError(try AppConfig.normalizeServerUrl("ftp://hub.example.com"))
        XCTAssertThrowsError(try AppConfig.normalizeServerUrl("javascript://hub.example.com"))
        XCTAssertThrowsError(try AppConfig.normalizeServerUrl("https://user:pass@hub.example.com"))
    }

    func testEnsureDefaultsGeneratesValidDeviceIdAndDownloadDir() throws {
        var cfg = AppConfig()
        let home = try makeTempDir("home")
        XCTAssertTrue(cfg.ensureDefaults(hostName: "  测试 Mac  ", home: home))
        XCTAssertTrue(AppConfig.isValidDeviceId(cfg.deviceId))
        XCTAssertEqual(cfg.deviceId.count, 32)
        XCTAssertEqual(cfg.deviceName, "测试 Mac")
        XCTAssertEqual(cfg.downloadDirectory, home.appendingPathComponent("Downloads/MikanHub").path)
        XCTAssertFalse(cfg.ensureDefaults(hostName: "x", home: home), "已完整的配置不应再改写")

        var bad = AppConfig(deviceId: "short")
        bad.ensureDefaults(hostName: "", home: home)
        XCTAssertTrue(AppConfig.isValidDeviceId(bad.deviceId))
        XCTAssertEqual(bad.deviceName, "Mac")
    }

    func testConfigDecodesOldFilesWithMissingFields() throws {
        let data = Data(#"{"serverUrl":"https://hub.example.com","deviceId":"abcdefabcdefabcdef"}"#.utf8)
        let cfg = try JSONDecoder().decode(AppConfig.self, from: data)
        XCTAssertEqual(cfg.serverUrl, "https://hub.example.com")
        XCTAssertTrue(cfg.autoDownloadFiles)
        XCTAssertTrue(cfg.hotkeyEnabled)
        XCTAssertNil(cfg.lastTarget)
        XCTAssertFalse(cfg.deviceDisabled, "旧配置默认未停用")
        XCTAssertNil(cfg.lastTargetAccount)
    }

    func testJSONFileConfigStoreRoundTripWithPrivatePermissions() throws {
        let dir = try makeTempDir("cfg")
        let store = JSONFileConfigStore(fileURL: dir.appendingPathComponent("nested/config.json"))
        XCTAssertEqual(store.load(), AppConfig(), "文件不存在时返回默认配置")
        var cfg = AppConfig(serverUrl: "https://hub.example.com", deviceId: Fixtures.thisDevice, deviceName: "Mac")
        cfg.lastTarget = SavedDropTarget(kind: .familyMember, deviceId: nil, userId: Fixtures.momId, displayName: "妈妈", isOwnDevice: false)
        try store.save(cfg)
        XCTAssertEqual(store.load(), cfg)
        let perms = try FileManager.default.attributesOfItem(atPath: store.fileURL.path)[.posixPermissions] as? NSNumber
        XCTAssertEqual(perms?.intValue, 0o600)
        let text = try String(contentsOf: store.fileURL, encoding: .utf8)
        XCTAssertFalse(text.contains("access_token"), "配置文件不得包含会话 Cookie")
        try Data("not json".utf8).write(to: store.fileURL)
        XCTAssertEqual(store.load(), AppConfig(), "损坏的配置安全回退为默认值")
    }

    // MARK: Cookies

    func testSplitCombinedSetCookieKeepsExpiresCommas() {
        let raw = "access_token=abc.def; Max-Age=2592000; Path=/; Expires=Sat, 30 Jan 2027 00:00:00 GMT; HttpOnly; SameSite=Lax, other=1; Path=/"
        let parts = CookieJar.splitCombinedSetCookie(raw)
        XCTAssertEqual(parts.count, 2)
        XCTAssertTrue(parts[0].hasPrefix("access_token=abc.def"))
        XCTAssertTrue(parts[0].contains("Expires=Sat, 30 Jan 2027"))
        XCTAssertEqual(parts[1], "other=1; Path=/")
    }

    func testParseSetCookieAttributes() throws {
        let url = URL(string: "https://hub.example.com/api/desktop/auth/poll")!
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let c = try XCTUnwrap(CookieJar.parse("access_token=tok; Max-Age=60; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax", requestURL: url, now: now))
        XCTAssertEqual(c.name, "access_token")
        XCTAssertEqual(c.value, "tok")
        XCTAssertEqual(c.path, "/")
        XCTAssertEqual(c.domain, "hub.example.com")
        XCTAssertTrue(c.hostOnly)
        XCTAssertTrue(c.httpOnly)
        XCTAssertTrue(c.secure)
        XCTAssertEqual(c.expiresAt, now.addingTimeInterval(60), "Max-Age 优先于 Expires")
        let noPath = try XCTUnwrap(CookieJar.parse("a=b", requestURL: url, now: now))
        XCTAssertEqual(noPath.path, "/api/desktop/auth", "缺省 Path 取请求路径的目录")
    }

    func testCookieForForeignDomainIsRejected() {
        let url = URL(string: "https://hub.example.com/api/x")!
        XCTAssertNil(CookieJar.parse("a=b; Domain=evil.example.net", requestURL: url))
        XCTAssertNotNil(CookieJar.parse("a=b; Domain=example.com", requestURL: url))
    }

    func testCookieHeaderMatchingRules() {
        let now = Date()
        let cookies = [
            StoredCookie(name: "access_token", value: "t", domain: "hub.example.com", path: "/", expiresAt: now.addingTimeInterval(60), secure: true, httpOnly: true, hostOnly: true),
            StoredCookie(name: "scoped", value: "s", domain: "hub.example.com", path: "/api/drop", secure: false, hostOnly: true),
            StoredCookie(name: "old", value: "o", domain: "hub.example.com", path: "/", expiresAt: now.addingTimeInterval(-1), hostOnly: true),
        ]
        XCTAssertEqual(CookieJar.cookieHeader(for: URL(string: "https://hub.example.com/api/drop/items")!, cookies: cookies, now: now), "scoped=s; access_token=t")
        XCTAssertEqual(CookieJar.cookieHeader(for: URL(string: "https://hub.example.com/api/dropzone")!, cookies: cookies, now: now), "access_token=t", "Path 前缀必须按段匹配")
        XCTAssertNil(CookieJar.cookieHeader(for: URL(string: "https://evil.example.com/")!, cookies: cookies, now: now), "绝不发给其他主机")
        XCTAssertNil(CookieJar.cookieHeader(for: URL(string: "https://sub.hub.example.com/")!, cookies: cookies, now: now), "host-only 不发给子域")
        XCTAssertNil(CookieJar.cookieHeader(for: URL(string: "http://hub.example.com/")!, cookies: Array(cookies.prefix(1)), now: now), "Secure Cookie 不走明文 http")
    }

    func testMergeHandlesRenewalAndDeletion() {
        let now = Date()
        let a = StoredCookie(name: "access_token", value: "old", domain: "hub.example.com")
        let renewed = StoredCookie(name: "access_token", value: "new", domain: "hub.example.com")
        XCTAssertEqual(CookieJar.merge(existing: [a], incoming: [renewed], now: now).map(\.value), ["new"])
        let deleted = StoredCookie(name: "access_token", value: "", domain: "hub.example.com", expiresAt: Date(timeIntervalSince1970: 0))
        XCTAssertTrue(CookieJar.merge(existing: [a], incoming: [deleted], now: now).isEmpty)
    }

    // MARK: SessionVault

    func testSessionVaultStateTransitions() throws {
        let secure = InMemorySecureDataStore()
        let vault = SessionVault(store: secure)
        XCTAssertEqual(vault.load(expectedServerUrl: Fixtures.server), .notFound)
        XCTAssertNil(vault.cookieHeader(for: URL(string: Fixtures.server + "/api/drop/devices")!))

        let cookie = StoredCookie(name: "access_token", value: "v", domain: "hub.example.com", expiresAt: Date().addingTimeInterval(600))
        try vault.save(StoredSession(serverUrl: Fixtures.server, cookies: [cookie], userId: Fixtures.meId, userDisplayName: "我"))
        XCTAssertEqual(secure.writeCount, 1)
        XCTAssertEqual(vault.cookieHeader(for: URL(string: Fixtures.server + "/api/drop/devices")!), "access_token=v")

        let reloaded = SessionVault(store: secure)
        guard case let .loaded(session) = reloaded.load(expectedServerUrl: Fixtures.server) else {
            return XCTFail("应能从安全存储恢复会话")
        }
        XCTAssertEqual(session.userDisplayName, "我")

        if case .loaded = reloaded.load(expectedServerUrl: "https://other.example.com") {
            XCTFail("会话不得用于其他服务器")
        }
        XCTAssertNil(reloaded.current, "服务器不匹配时不返回会话")

        try reloaded.clear()
        XCTAssertEqual(secure.deleteCount, 1)
        XCTAssertEqual(reloaded.load(expectedServerUrl: Fixtures.server), .notFound)
    }

    func testSessionVaultRejectsCorruptAndExpired() throws {
        let corrupt = SessionVault(store: InMemorySecureDataStore(initial: Data("{bad".utf8)))
        guard case .invalid = corrupt.load(expectedServerUrl: Fixtures.server) else { return XCTFail("损坏数据应返回 invalid") }

        let secure = InMemorySecureDataStore()
        let vault = SessionVault(store: secure)
        let expired = StoredCookie(name: "access_token", value: "v", domain: "hub.example.com", expiresAt: Date().addingTimeInterval(-10))
        try vault.save(StoredSession(serverUrl: Fixtures.server, cookies: [expired]))
        guard case .invalid = SessionVault(store: secure).load(expectedServerUrl: Fixtures.server) else { return XCTFail("过期会话应要求重新登录") }
    }

    func testLogoutClearFailureIsReportedNotSwallowed() throws {
        let secure = InMemorySecureDataStore()
        let vault = SessionVault(store: secure)
        try vault.save(StoredSession(serverUrl: Fixtures.server, cookies: [StoredCookie(name: "access_token", value: "v", domain: "hub.example.com")]))
        secure.failNextDelete = .keychain("模拟钥匙串故障")
        XCTAssertThrowsError(try vault.clear())
    }

    func testVaultAbsorbsRenewedAndDeletedCookies() throws {
        let h = Harness()
        let url = URL(string: Fixtures.server + "/api/drop/items")!
        try h.vault.absorb(setCookieHeaders: ["access_token=renewed; Path=/; HttpOnly; Secure"], requestURL: url)
        XCTAssertEqual(h.vault.cookieHeader(for: url), "access_token=renewed")
        try h.vault.absorb(setCookieHeaders: ["access_token=; Path=/; Max-Age=0"], requestURL: url)
        XCTAssertNil(h.vault.current, "服务端清除 Cookie 后本地会话随之清除")
    }

    // MARK: Keychain（真机钥匙串；CI 无钥匙串访问权限时跳过而不是误判通过）

    func testKeychainStoreRoundTrip() throws {
        #if canImport(Security)
        let store = KeychainStore(service: "org.mikanhub.tests.\(UUID().uuidString)", account: "session")
        do {
            XCTAssertNil(try store.read())
            try store.write(Data("one".utf8))
        } catch MikanHubError.keychainUnavailable(let status, let message) {
            // 只有「环境层面无法访问钥匙串」才跳过；其他任何钥匙串错误都是真失败
            throw XCTSkip("当前环境无法访问钥匙串（\(status)）：\(message)")
        }
        defer { try? store.delete() }
        XCTAssertEqual(try store.read(), Data("one".utf8))
        try store.write(Data("two".utf8))
        XCTAssertEqual(try store.read(), Data("two".utf8), "已有条目走 SecItemUpdate")
        try store.delete()
        XCTAssertNil(try store.read())
        XCTAssertNoThrow(try store.delete(), "重复删除不报错")
        #else
        throw XCTSkip("Security 不可用")
        #endif
    }
    func testKeychainErrorClassification() {
        #if canImport(Security)
        for status in [errSecInteractionNotAllowed, errSecMissingEntitlement, errSecNotAvailable, errSecNoSuchKeychain, errSecNoDefaultKeychain] {
            guard case .keychainUnavailable = KeychainStore.error(status, action: "读取钥匙串失败") else {
                return XCTFail("\(status) 应归类为环境不可用")
            }
        }
        for status in [errSecDecode, errSecAuthFailed, errSecDuplicateItem, errSecParam] {
            guard case let .keychain(message) = KeychainStore.error(status, action: "写入钥匙串失败") else {
                return XCTFail("\(status) 是真正的读写失败，不能当成环境问题跳过")
            }
            XCTAssertTrue(message.hasPrefix("写入钥匙串失败"))
        }
        #endif
    }

    func testDeviceDisabledAndAccountFieldsRoundTrip() throws {
        var cfg = AppConfig(serverUrl: Fixtures.server, deviceId: Fixtures.thisDevice, deviceName: "Mac")
        cfg.deviceDisabled = true
        cfg.lastTargetAccount = AppConfig.accountKey(serverUrl: Fixtures.server, userId: Fixtures.meId)
        let decoded = try JSONDecoder().decode(AppConfig.self, from: JSONEncoder().encode(cfg))
        XCTAssertEqual(decoded, cfg)
        XCTAssertEqual(AppConfig.accountKey(serverUrl: Fixtures.server, userId: nil), Fixtures.server + "|")
    }
}
