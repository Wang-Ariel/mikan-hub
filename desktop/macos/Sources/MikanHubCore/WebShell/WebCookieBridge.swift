import Foundation

public enum WebCookieSameSite: String, Codable, Equatable, Hashable, Sendable {
    case lax
    case strict
    // 不叫 none：避免与 Optional.none 混淆触发编译警告。
    case noRestriction
}

/// WKHTTPCookieStore 与 SessionVault 之间传递的值类型（HTTPCookie 不是 Sendable，跨隔离域只传它）。
/// domain 一律不带前导点；hostOnly 表示未声明 Domain 属性。
public struct WebCookieRecord: Equatable, Hashable, Sendable {
    public var name: String
    public var value: String
    public var domain: String
    public var path: String
    public var expiresAt: Date?
    public var secure: Bool
    public var httpOnly: Bool
    public var hostOnly: Bool
    public var sameSite: WebCookieSameSite?

    public init(name: String, value: String, domain: String, path: String = "/", expiresAt: Date? = nil, secure: Bool = false, httpOnly: Bool = true, hostOnly: Bool = true, sameSite: WebCookieSameSite? = .lax) {
        self.name = name
        self.value = value
        self.domain = domain
        self.path = path
        self.expiresAt = expiresAt
        self.secure = secure
        self.httpOnly = httpOnly
        self.hostOnly = hostOnly
        self.sameSite = sameSite
    }

    /// 从 WebKit 的 domain 字段构造：前导点表示 domain cookie（非 hostOnly）。
    public init(name: String, value: String, webKitDomain: String, path: String, expiresAt: Date?, secure: Bool, httpOnly: Bool, sameSite: WebCookieSameSite?) {
        let lowered: String = webKitDomain.lowercased()
        let isHostOnly: Bool = !lowered.hasPrefix(".")
        let stripped: String = isHostOnly ? lowered : String(lowered.dropFirst())
        let normalizedPath: String = path.isEmpty ? "/" : path
        self.init(name: name, value: value, domain: stripped, path: normalizedPath, expiresAt: expiresAt, secure: secure, httpOnly: httpOnly, hostOnly: isHostOnly, sameSite: sameSite)
    }
}

public enum WebCookieSyncDecision: Equatable, Sendable {
    /// WebView 内续期：用这组 Cookie 覆盖 SessionVault。
    case renewed([StoredCookie])
    /// WebView 内登出或会话 Cookie 全部失效：清空 SessionVault。
    case loggedOut
    case unchanged
    /// 同名 Cookie 的作用域或保护属性与登录会话不符（扩大到父域、换路径、去掉 HttpOnly / Secure、空值或出现多份）：
    /// 一律不写回钥匙串，也不当作登出，由 UI 明确提示。
    case rejected(String)
}

/// SessionVault ⇄ WKHTTPCookieStore 的纯逻辑映射与双向同步决策。
public enum WebCookieBridge {
    public static func record(from cookie: StoredCookie) -> WebCookieRecord {
        WebCookieRecord(name: cookie.name, value: cookie.value, domain: cookie.domain.lowercased(), path: cookie.path, expiresAt: cookie.expiresAt, secure: cookie.secure, httpOnly: cookie.httpOnly, hostOnly: cookie.hostOnly, sameSite: .lax)
    }

    public static func storedCookie(from record: WebCookieRecord) -> StoredCookie {
        StoredCookie(name: record.name, value: record.value, domain: record.domain.lowercased(), path: record.path, expiresAt: record.expiresAt, secure: record.secure, httpOnly: record.httpOnly, hostOnly: record.hostOnly)
    }

    /// 只注入属于 serverUrl、且会话绑定服务器与之同源的未过期会话 Cookie。
    public static func recordsToInject(session: StoredSession, serverUrl: URL, now: Date) -> [WebCookieRecord] {
        guard sessionBelongs(session, to: serverUrl) else { return [] }
        var result: [WebCookieRecord] = []
        for cookie in session.cookies where cookie.matches(serverUrl, now: now) {
            result.append(record(from: cookie))
        }
        return result
    }

    /// HTTPCookie(properties:) 所需字典；hostOnly 用不带前导点的 domain，HttpOnly 用自定义键。
    public static func httpCookieProperties(for record: WebCookieRecord) -> [HTTPCookiePropertyKey: Any] {
        var props: [HTTPCookiePropertyKey: Any] = [:]
        props[.name] = record.name
        props[.value] = record.value
        let domain: String = record.hostOnly ? record.domain : "." + record.domain
        props[.domain] = domain
        let path: String = record.path.isEmpty ? "/" : record.path
        props[.path] = path
        if let expires = record.expiresAt { props[.expires] = expires }
        if record.secure { props[.secure] = "TRUE" }
        if record.httpOnly { props[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
        if let sameSite = record.sameSite {
            switch sameSite {
            case .lax: props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteLax.rawValue
            case .strict: props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteStrict.rawValue
            case .noRestriction: break
            }
        }
        return props
    }

    /// 由 `httpCookieProperties(for:)` 构造注入 WKHTTPCookieStore 的 HTTPCookie；属性非法时返回 nil，由调用方显式报错。
    public static func httpCookie(for record: WebCookieRecord) -> HTTPCookie? {
        let props: [HTTPCookiePropertyKey: Any] = httpCookieProperties(for: record)
        return HTTPCookie(properties: props)
    }

    /// WKHTTPCookieStore.allCookies() 的结果映射为值类型；domain 的前导点表示 domain cookie。
    public static func record(from cookie: HTTPCookie) -> WebCookieRecord {
        var sameSite: WebCookieSameSite? = nil
        if let policy: HTTPCookieStringPolicy = cookie.sameSitePolicy {
            if policy == HTTPCookieStringPolicy.sameSiteStrict {
                sameSite = .strict
            } else if policy == HTTPCookieStringPolicy.sameSiteLax {
                sameSite = .lax
            }
        }
        return WebCookieRecord(
            name: cookie.name,
            value: cookie.value,
            webKitDomain: cookie.domain,
            path: cookie.path,
            expiresAt: cookie.expiresDate,
            secure: cookie.isSecure,
            httpOnly: cookie.isHTTPOnly,
            sameSite: sameSite
        )
    }

    /// 比较 WebKit 当前 Cookie 与会话。只看会话中已有的名字，并且只接受与原会话 Cookie 作用域完全一致
    /// （domain、hostOnly、path 相同）、保护属性不降级（原为 HttpOnly / Secure 的必须仍是）、值非空的那一份：
    /// - 该名字在 serverUrl 上完全没有可见的 Cookie → 视为这一项已删除；全部删除即 `.loggedOut`；
    /// - 有可见的同名 Cookie 但作用域不同、出现多份、属性降级或空值 → `.rejected`，绝不写回；
    /// - 第三方 / 跨源 Cookie（对 serverUrl 不可见）一律忽略。
    public static func reconcile(session: StoredSession, webCookies: [WebCookieRecord], serverUrl: URL, now: Date) -> WebCookieSyncDecision {
        guard sessionBelongs(session, to: serverUrl), !session.cookies.isEmpty else { return .unchanged }
        var updated: [StoredCookie] = []
        for existing in session.cookies {
            let visible: [StoredCookie] = visibleCookies(named: existing.name, in: webCookies, serverUrl: serverUrl, now: now)
            if visible.isEmpty {
                continue
            }
            guard visible.count == 1, let candidate = visible.first else {
                return .rejected("主窗口中出现了多份名为「\(existing.name)」的 Cookie")
            }
            if let problem = scopeOrProtectionProblem(candidate: candidate, existing: existing) {
                return .rejected(problem)
            }
            updated.append(candidate)
        }
        if updated.isEmpty { return .loggedOut }
        if equivalent(updated, session.cookies) { return .unchanged }
        return .renewed(updated)
    }

    /// 返回 nil 表示可以作为原会话 Cookie 的续期。
    static func scopeOrProtectionProblem(candidate: StoredCookie, existing: StoredCookie) -> String? {
        let sameDomain: Bool = candidate.domain.lowercased() == existing.domain.lowercased()
        if !sameDomain || candidate.hostOnly != existing.hostOnly || candidate.path != existing.path {
            return "Cookie「\(existing.name)」的作用域与登录会话不一致"
        }
        if existing.httpOnly && !candidate.httpOnly {
            return "Cookie「\(existing.name)」失去了 HttpOnly 保护"
        }
        if existing.secure && !candidate.secure {
            return "Cookie「\(existing.name)」失去了 Secure 保护"
        }
        if candidate.value.isEmpty {
            return "Cookie「\(existing.name)」的值为空"
        }
        return nil
    }

    static func sessionBelongs(_ session: StoredSession, to serverUrl: URL) -> Bool {
        guard let sessionURL = URL(string: session.serverUrl) else { return false }
        guard let a = WebOrigin(url: sessionURL), let b = WebOrigin(url: serverUrl) else { return false }
        return a == b
    }

    /// WebView 会随 serverUrl 请求发出的同名 Cookie（作用域覆盖该地址且未过期）。
    private static func visibleCookies(named name: String, in records: [WebCookieRecord], serverUrl: URL, now: Date) -> [StoredCookie] {
        var result: [StoredCookie] = []
        for record in records where record.name == name {
            let cookie: StoredCookie = storedCookie(from: record)
            if cookie.matches(serverUrl, now: now) {
                result.append(cookie)
            }
        }
        return result
    }

    /// WebKit 可能把过期时间截断到秒：1 秒内视为相同，避免反复写 Keychain。
    private static func equivalent(_ lhs: [StoredCookie], _ rhs: [StoredCookie]) -> Bool {
        guard lhs.count == rhs.count else { return false }
        for (a, b) in zip(lhs, rhs) {
            if a.name != b.name || a.value != b.value || a.path != b.path { return false }
            if a.domain.lowercased() != b.domain.lowercased() { return false }
            if a.secure != b.secure || a.httpOnly != b.httpOnly || a.hostOnly != b.hostOnly { return false }
            switch (a.expiresAt, b.expiresAt) {
            case (nil, nil):
                continue
            case let (x?, y?):
                let delta: TimeInterval = abs(x.timeIntervalSince(y))
                if delta >= 1 { return false }
            default:
                return false
            }
        }
        return true
    }
}
