import Foundation

/// 登录会话 Cookie（只保存服务端下发的 HttpOnly 会话，不接收任何第三方 Cookie）。
public struct StoredCookie: Codable, Equatable, Sendable {
    public var name: String
    public var value: String
    public var domain: String
    public var path: String
    public var expiresAt: Date?
    public var secure: Bool
    public var httpOnly: Bool
    /// 未声明 Domain 属性时只发给完全相同的主机（RFC 6265 host-only）。
    public var hostOnly: Bool

    public init(name: String, value: String, domain: String, path: String = "/", expiresAt: Date? = nil, secure: Bool = false, httpOnly: Bool = true, hostOnly: Bool = true) {
        self.name = name
        self.value = value
        self.domain = domain
        self.path = path
        self.expiresAt = expiresAt
        self.secure = secure
        self.httpOnly = httpOnly
        self.hostOnly = hostOnly
    }

    public func isExpired(at now: Date) -> Bool {
        guard let exp = expiresAt else { return false }
        return exp <= now
    }

    public func matches(_ url: URL, now: Date) -> Bool {
        guard !isExpired(at: now), let host = url.host?.lowercased() else { return false }
        let scheme = (url.scheme ?? "").lowercased()
        if secure && scheme != "https" { return false }
        let d = domain.lowercased()
        if hostOnly {
            if host != d { return false }
        } else if host != d && !host.hasSuffix("." + d) {
            return false
        }
        let reqPath = url.path.isEmpty ? "/" : url.path
        if path == "/" || reqPath == path { return true }
        if reqPath.hasPrefix(path) {
            return path.hasSuffix("/") || reqPath.dropFirst(path.count).first == "/"
        }
        return false
    }
}

/// 极简 Set-Cookie 解析与 Cookie 头拼装（RFC 6265 子集），全部纯逻辑、可单测。
public enum CookieJar {
    /// URLSession 会把多个 Set-Cookie 合并为一个以逗号分隔的值；只在「逗号后紧跟 name=」处拆分，Expires 里的逗号不受影响。
    public static func splitCombinedSetCookie(_ raw: String) -> [String] {
        var parts: [String] = []
        var current = ""
        let chars = Array(raw)
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if ch == "," && startsNewCookie(chars, from: i + 1) {
                let trimmed = current.trimmingCharacters(in: .whitespaces)
                if !trimmed.isEmpty { parts.append(trimmed) }
                current = ""
            } else {
                current.append(ch)
            }
            i += 1
        }
        let trimmed = current.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty { parts.append(trimmed) }
        return parts
    }

    private static func startsNewCookie(_ chars: [Character], from start: Int) -> Bool {
        var j = start
        while j < chars.count, chars[j] == " " { j += 1 }
        let tokenStart = j
        while j < chars.count, isTokenChar(chars[j]) { j += 1 }
        return j > tokenStart && j < chars.count && chars[j] == "="
    }

    private static func isTokenChar(_ c: Character) -> Bool {
        if c.isLetter || c.isNumber { return c.isASCII }
        return "!#$%&'*+-.^_`|~".contains(c)
    }

    /// 解析单条 Set-Cookie；Domain 不与请求主机匹配（防跨站种 Cookie）时返回 nil。
    public static func parse(_ header: String, requestURL: URL, now: Date = Date()) -> StoredCookie? {
        guard let host = requestURL.host?.lowercased(), !host.isEmpty else { return nil }
        let segments = header.split(separator: ";", omittingEmptySubsequences: false).map { String($0) }
        guard let first = segments.first, let eq = first.firstIndex(of: "=") else { return nil }
        let name = first[first.startIndex..<eq].trimmingCharacters(in: .whitespaces)
        var value = first[first.index(after: eq)...].trimmingCharacters(in: .whitespaces)
        if value.count >= 2, value.hasPrefix("\""), value.hasSuffix("\"") {
            value = String(value.dropFirst().dropLast())
        }
        guard !name.isEmpty else { return nil }

        var cookie = StoredCookie(name: name, value: value, domain: host, path: defaultPath(requestURL), expiresAt: nil, secure: false, httpOnly: false, hostOnly: true)
        var maxAgeSeen = false
        for seg in segments.dropFirst() {
            let pair = seg.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let key = pair[0].trimmingCharacters(in: .whitespaces).lowercased()
            let val = pair.count > 1 ? pair[1].trimmingCharacters(in: .whitespaces) : ""
            switch key {
            case "domain":
                var d = val.lowercased()
                if d.hasPrefix(".") { d.removeFirst() }
                guard !d.isEmpty else { continue }
                // Domain 必须是请求主机本身或其父域，否则整条拒收
                guard host == d || host.hasSuffix("." + d) else { return nil }
                cookie.domain = d
                cookie.hostOnly = false
            case "path":
                if val.hasPrefix("/") { cookie.path = val }
            case "max-age":
                if let secs = Int(val) {
                    maxAgeSeen = true
                    cookie.expiresAt = secs <= 0 ? Date(timeIntervalSince1970: 0) : now.addingTimeInterval(TimeInterval(secs))
                }
            case "expires":
                if !maxAgeSeen, let d = parseHTTPDate(val) { cookie.expiresAt = d }
            case "secure":
                cookie.secure = true
            case "httponly":
                cookie.httpOnly = true
            default:
                break
            }
        }
        return cookie
    }

    public static func parseAll(_ headers: [String], requestURL: URL, now: Date = Date()) -> [StoredCookie] {
        headers.compactMap { parse($0, requestURL: requestURL, now: now) }
    }

    /// 合并新 Cookie：同名同域同路径覆盖，已过期（含 Max-Age=0 删除指令）的移除。
    public static func merge(existing: [StoredCookie], incoming: [StoredCookie], now: Date = Date()) -> [StoredCookie] {
        var out = existing.filter { !$0.isExpired(at: now) }
        for c in incoming {
            out.removeAll { $0.name == c.name && $0.domain == c.domain && $0.path == c.path }
            if !c.isExpired(at: now) { out.append(c) }
        }
        return out
    }

    public static func cookieHeader(for url: URL, cookies: [StoredCookie], now: Date = Date()) -> String? {
        let matched = cookies
            .filter { $0.matches(url, now: now) }
            .sorted { $0.path.count > $1.path.count }
        guard !matched.isEmpty else { return nil }
        return matched.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    static func defaultPath(_ url: URL) -> String {
        let p = url.path
        guard p.hasPrefix("/"), let idx = p.lastIndex(of: "/"), idx != p.startIndex else { return "/" }
        return String(p[p.startIndex..<idx])
    }

    static func parseHTTPDate(_ raw: String) -> Date? {
        let formats = ["EEE, dd MMM yyyy HH:mm:ss zzz", "EEEE, dd-MMM-yy HH:mm:ss zzz", "EEE, dd-MMM-yyyy HH:mm:ss zzz", "EEE MMM d HH:mm:ss yyyy"]
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        for fmt in formats {
            f.dateFormat = fmt
            if let d = f.date(from: raw) { return d }
        }
        return nil
    }
}
