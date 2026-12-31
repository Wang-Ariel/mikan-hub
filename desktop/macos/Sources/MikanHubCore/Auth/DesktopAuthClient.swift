import Foundation

public struct DesktopAuthStart: Equatable, Sendable {
    public let pairId: String
    public let authorizeURL: URL
    public let expiresAt: Date
    public let pollInterval: TimeInterval
    public let codeVerifier: String
}

public enum DesktopAuthPollStatus: String, Equatable, Sendable {
    case pending
    case approved
    case denied
    case expired
}

public struct DesktopAuthPollResult: Equatable, Sendable {
    public let status: DesktopAuthPollStatus
    public let userId: String?
    public let userDisplayName: String?
    public let message: String
}

public struct SessionCheckResult: Equatable, Sendable {
    public let authenticated: Bool
    public let userId: String?
    public let displayName: String?
}

/// 浏览器一键授权登录（PKCE S256，免手填令牌），严格对齐 `family-hub/desktop-auth.js`：
/// 1. `POST /api/desktop/auth/start` `{ deviceName, platform: "mac", codeChallenge, codeChallengeMethod: "S256" }`
///    → 201 `{ pairId, authorizeUrl, expiresAt(ms), pollIntervalMs }`
/// 2. 在系统默认浏览器打开同源的 `/desktop-auth?pair=…`，用户点「允许登录」
/// 3. `POST /api/desktop/auth/poll` `{ pairId, codeVerifier }` → `{ status: pending|approved|denied|expired }`；
///    approved 时同一响应带 `Set-Cookie: access_token=…`（一次性消费）与 `user: { id, name, email }`
public final class DesktopAuthClient {
    public static let platform = "mac"
    private let api: APIClient
    public var minimumPollInterval: TimeInterval = 1
    public var maximumPollInterval: TimeInterval = 10
    /// 测试可注入的睡眠函数。
    public var sleeper: (TimeInterval) async throws -> Void = { seconds in
        try await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
    }
    public var clock: () -> Date = { Date() }

    public init(api: APIClient) {
        self.api = api
    }

    public func start(deviceName: String) async throws -> DesktopAuthStart {
        guard let base = api.baseURL else { throw MikanHubError.invalidConfiguration("请先配置 Mikan Hub 服务器地址") }
        let pkce = PKCE.makeS256()
        let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        // 登录发起与轮询都不携带旧会话 Cookie：重新登录绝不依赖可能已失效或属于他人的旧登录态
        let resp = try await api.sendJSON("POST", "/api/desktop/auth/start", body: [
            "deviceName": name.isEmpty ? "Mac" : String(name.prefix(40)),
            "platform": DesktopAuthClient.platform,
            "codeChallenge": pkce.codeChallenge,
            "codeChallengeMethod": "S256",
        ], includeSession: false)
        let obj = try APIClient.parseObject(resp.body)
        guard let pairId = JSONValue.string(obj, "pairId"), !pairId.isEmpty,
              let rawAuthorize = JSONValue.string(obj, "authorizeUrl"), !rawAuthorize.isEmpty
        else {
            throw MikanHubError.invalidResponse("服务器返回的授权信息不完整（缺少 pairId 或 authorizeUrl）")
        }
        let authorizeURL = try DesktopAuthClient.resolveSafeAuthorizeURL(base: base, raw: rawAuthorize)
        let expiresAt = JSONValue.int64(obj, "expiresAt").map { DesktopAuthClient.dateFromEpoch($0) } ?? clock().addingTimeInterval(300)
        let pollMs = JSONValue.int64(obj, "pollIntervalMs") ?? 2000
        let interval = min(maximumPollInterval, max(minimumPollInterval, Double(pollMs) / 1000.0))
        return DesktopAuthStart(pairId: pairId, authorizeURL: authorizeURL, expiresAt: expiresAt, pollInterval: interval, codeVerifier: pkce.codeVerifier)
    }

    public func pollOnce(_ start: DesktopAuthStart) async throws -> DesktopAuthPollResult {
        var req = try api.makeRequest("POST", "/api/desktop/auth/poll", includeSession: false)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try APIClient.jsonBody(["pairId": start.pairId, "codeVerifier": start.codeVerifier])
        let resp = try await api.transport.send(req)
        guard resp.isSuccess else {
            throw MikanHubError.fromResponse(status: resp.status, body: resp.body)
        }
        let obj = try APIClient.parseObject(resp.body)
        let statusRaw = (JSONValue.string(obj, "status") ?? "").lowercased()
        switch statusRaw {
        case "pending":
            return DesktopAuthPollResult(status: .pending, userId: nil, userDisplayName: nil, message: "等待浏览器确认授权…")
        case "denied":
            return DesktopAuthPollResult(status: .denied, userId: nil, userDisplayName: nil, message: "浏览器端已取消本次登录授权")
        case "expired":
            return DesktopAuthPollResult(status: .expired, userId: nil, userDisplayName: nil, message: "登录授权请求已过期，请重新发起")
        case "approved":
            guard let requestURL = req.url else { throw MikanHubError.invalidResponse("请求地址无效") }
            let cookies = CookieJar.parseAll(resp.setCookieHeaders, requestURL: requestURL, now: clock())
                .filter { !$0.isExpired(at: clock()) }
            guard !cookies.isEmpty else {
                throw MikanHubError.invalidResponse("授权已通过，但响应未下发登录 Cookie，请重试")
            }
            let user = JSONValue.object(obj, "user")
            let userId = JSONValue.string(user, "id")
            let name = JSONValue.string(user, "name") ?? JSONValue.string(user, "displayName")
            guard let base = api.baseURL else { throw MikanHubError.invalidConfiguration("请先配置 Mikan Hub 服务器地址") }
            try api.vault.save(StoredSession(serverUrl: DesktopAuthClient.serverKey(base), cookies: cookies, userId: userId, userDisplayName: name, savedAt: clock()))
            return DesktopAuthPollResult(status: .approved, userId: userId, userDisplayName: name, message: "登录成功")
        default:
            // 无法识别的状态一律拒绝建立登录态，绝不默认当作成功
            throw MikanHubError.invalidResponse("服务器返回了无法识别的授权状态（\(statusRaw.isEmpty ? "空" : statusRaw)），请重试")
        }
    }

    /// 轮询直到非 pending 或超时；取消时抛 CancellationError。
    public func waitForApproval(_ start: DesktopAuthStart, onUpdate: ((DesktopAuthPollResult) -> Void)? = nil) async throws -> DesktopAuthPollResult {
        while true {
            try Task.checkCancellation()
            if clock() >= start.expiresAt {
                return DesktopAuthPollResult(status: .expired, userId: nil, userDisplayName: nil, message: "登录授权请求已超时，请重新发起")
            }
            let result = try await pollOnce(start)
            onUpdate?(result)
            if result.status != .pending { return result }
            let remaining = start.expiresAt.timeIntervalSince(clock())
            if remaining <= 0 {
                return DesktopAuthPollResult(status: .expired, userId: nil, userDisplayName: nil, message: "登录授权请求已超时，请重新发起")
            }
            try await sleeper(min(start.pollInterval, remaining))
        }
    }

    /// 校验当前会话是否仍有效（`GET /api/family/me` → `{ authenticated, user }`）。
    public func checkSession() async throws -> SessionCheckResult {
        let obj = try await api.getJSON("/api/family/me")
        let authed = JSONValue.bool(obj, "authenticated") ?? false
        let user = JSONValue.object(obj, "user")
        return SessionCheckResult(
            authenticated: authed,
            userId: JSONValue.string(user, "id"),
            displayName: JSONValue.string(user, "displayName") ?? JSONValue.string(user, "name")
        )
    }

    /// 尽力通知服务端注销，随后必须删除本地钥匙串会话；本地删除失败时抛错，绝不谎报已退出。
    public func logout() async throws {
        if api.vault.hasSession, api.baseURL != nil {
            do {
                let req = try api.makeRequest("POST", "/api/desktop/auth/logout")
                let resp = try await api.transport.send(req)
                if resp.status == 404 {
                    let fallback = try api.makeRequest("POST", "/api/auth/logout")
                    _ = try await api.transport.send(fallback)
                }
            } catch {
                // 网络不可达也要继续清理本地凭据
            }
        }
        try api.vault.clear()
    }

    /// 只允许打开与服务器同源（scheme + host + port 一致）的 http(s) 授权页。
    public static func resolveSafeAuthorizeURL(base: URL, raw: String) throws -> URL {
        guard let resolved = URL(string: raw, relativeTo: base)?.absoluteURL else {
            throw MikanHubError.invalidResponse("服务器返回的授权地址格式无效")
        }
        let scheme = (resolved.scheme ?? "").lowercased()
        guard scheme == "http" || scheme == "https" else {
            throw MikanHubError.invalidResponse("拒绝打开非 http(s) 协议的授权链接")
        }
        guard origin(of: resolved) == origin(of: base) else {
            throw MikanHubError.invalidResponse("拒绝跳转到非同源授权地址")
        }
        return resolved
    }

    static func origin(of url: URL) -> String {
        let scheme = (url.scheme ?? "").lowercased()
        let host = (url.host ?? "").lowercased()
        let defaultPort = scheme == "https" ? 443 : (scheme == "http" ? 80 : -1)
        let port = url.port ?? defaultPort
        return "\(scheme)://\(host):\(port)"
    }

    /// 会话绑定键：与 `AppConfig.serverUrl` 的规范化结果一致。
    public static func serverKey(_ base: URL) -> String {
        (try? AppConfig.normalizeServerUrl(base.absoluteString)) ?? base.absoluteString
    }

    /// 服务端 expiresAt 为毫秒；兼容秒级时间戳。
    static func dateFromEpoch(_ raw: Int64) -> Date {
        raw > 10_000_000_000 ? Date(timeIntervalSince1970: Double(raw) / 1000.0) : Date(timeIntervalSince1970: Double(raw))
    }
}
