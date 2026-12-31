import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// 统一的 Mikan Hub API 访问入口：拼接服务器地址、附加 Keychain 会话 Cookie、吸收续期 Set-Cookie、
/// 把非 2xx 转成带服务端文案的 `MikanHubError.api`。不发送 Origin 头（服务端对无 Origin 的原生客户端放行）。
public final class APIClient: Sendable {
    public let transport: HTTPTransport
    public let vault: SessionVault
    private let baseURLProvider: @Sendable () -> URL?
    public let userAgent: String

    public init(transport: HTTPTransport, vault: SessionVault, userAgent: String = "MikanHub-macOS", baseURL: @escaping @Sendable () -> URL?) {
        self.transport = transport
        self.vault = vault
        self.userAgent = userAgent
        self.baseURLProvider = baseURL
    }

    public var baseURL: URL? { baseURLProvider() }

    /// 固定在某个会话上的客户端：服务器地址与 Cookie 都取自该会话快照，与之后的账号切换完全隔离。
    public func pinned(to session: StoredSession) -> APIClient {
        let base = URL(string: session.serverUrl)
        return APIClient(transport: transport, vault: SessionVault(pinned: session), userAgent: userAgent) { base }
    }

    /// 只接受以 "/" 开头的站内相对路径，杜绝被拼成其他主机。
    public func url(_ pathAndQuery: String) throws -> URL {
        guard let base = baseURL else { throw MikanHubError.invalidConfiguration("请先配置 Mikan Hub 服务器地址") }
        guard pathAndQuery.hasPrefix("/"), !pathAndQuery.hasPrefix("//") else {
            throw MikanHubError.validation("非法的请求路径")
        }
        let baseString = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
        guard let full = URL(string: baseString + pathAndQuery), full.host?.lowercased() == base.host?.lowercased() else {
            throw MikanHubError.validation("非法的请求路径")
        }
        return full
    }

    public func makeRequest(_ method: String, _ pathAndQuery: String, includeSession: Bool = true, accept: String = "application/json") throws -> URLRequest {
        let u = try url(pathAndQuery)
        var req = URLRequest(url: u)
        req.httpMethod = method
        req.setValue(accept, forHTTPHeaderField: "Accept")
        req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        req.httpShouldHandleCookies = false
        if includeSession, let cookie = vault.cookieHeader(for: u) {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        return req
    }

    public static func jsonBody(_ object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object, options: [])
    }

    /// 发送并要求 2xx；401 统一映射为 `.api(status: 401, …)` 便于上层清理会话。
    @discardableResult
    public func perform(_ request: URLRequest, absorbCookies: Bool = true) async throws -> HTTPResponse {
        let resp = try await transport.send(request)
        if absorbCookies, let u = request.url {
            try? vault.absorb(setCookieHeaders: resp.setCookieHeaders, requestURL: u)
        }
        guard resp.isSuccess else {
            throw MikanHubError.fromResponse(status: resp.status, body: resp.body)
        }
        return resp
    }

    public func getJSON(_ pathAndQuery: String) async throws -> [String: Any] {
        let req = try makeRequest("GET", pathAndQuery)
        let resp = try await perform(req)
        return try APIClient.parseObject(resp.body)
    }

    public func sendJSON(_ method: String, _ pathAndQuery: String, body: [String: Any], includeSession: Bool = true) async throws -> HTTPResponse {
        var req = try makeRequest(method, pathAndQuery, includeSession: includeSession)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try APIClient.jsonBody(body)
        return try await perform(req, absorbCookies: includeSession)
    }

    public static func parseObject(_ data: Data) throws -> [String: Any] {
        guard let obj = try? JSONSerialization.jsonObject(with: data), let dict = obj as? [String: Any] else {
            throw MikanHubError.invalidResponse("服务器返回的数据格式无效")
        }
        return dict
    }
}

/// JSON 宽松取值工具（服务端字段缺失时安全降级为 nil，而不是崩溃）。
enum JSONValue {
    static func string(_ obj: [String: Any]?, _ key: String) -> String? {
        guard let v = obj?[key] else { return nil }
        if let s = v as? String { return s }
        return nil
    }

    static func bool(_ obj: [String: Any]?, _ key: String) -> Bool? {
        guard let v = obj?[key] else { return nil }
        if let n = v as? NSNumber { return CFGetTypeID(n) == CFBooleanGetTypeID() ? n.boolValue : nil }
        return nil
    }

    static func int64(_ obj: [String: Any]?, _ key: String) -> Int64? {
        guard let v = obj?[key] else { return nil }
        if let n = v as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
            let d = n.doubleValue
            return d.isFinite ? n.int64Value : nil
        }
        return nil
    }

    static func object(_ obj: [String: Any]?, _ key: String) -> [String: Any]? {
        obj?[key] as? [String: Any]
    }

    static func array(_ obj: [String: Any]?, _ key: String) -> [[String: Any]]? {
        guard let arr = obj?[key] as? [Any] else { return nil }
        return arr.compactMap { $0 as? [String: Any] }
    }
}
