import Foundation

/// Keychain 中保存的登录会话（与服务器地址绑定，换服务器即失效，绝不把 Cookie 发给别的主机）。
public struct StoredSession: Codable, Equatable, Sendable {
    public var serverUrl: String
    public var cookies: [StoredCookie]
    public var userId: String?
    public var userDisplayName: String?
    public var savedAt: Date

    public init(serverUrl: String, cookies: [StoredCookie], userId: String? = nil, userDisplayName: String? = nil, savedAt: Date = Date()) {
        self.serverUrl = serverUrl
        self.cookies = cookies
        self.userId = userId
        self.userDisplayName = userDisplayName
        self.savedAt = savedAt
    }
}

extension StoredSession {
    /// 同一次登录：服务器、用户与会话 Cookie 值都相同（续期只换 Cookie 值时视为新的登录，不会被旧的清除操作删掉）。
    public static func sameLogin(_ a: StoredSession, _ b: StoredSession) -> Bool {
        a.serverUrl == b.serverUrl && a.userId == b.userId
            && a.cookies.map { "\($0.name)=\($0.value)" } == b.cookies.map { "\($0.name)=\($0.value)" }
    }
}

public enum SessionLoadState: Equatable, Sendable {
    case loaded(StoredSession)
    case notFound
    /// 钥匙串内容损坏或属于其他服务器：调用方应提示重新登录（不会自动沿用）。
    case invalid(String)
}

/// 会话状态机：内存缓存 + SecureDataStore 持久化。所有方法线程安全。
public final class SessionVault: @unchecked Sendable {
    private let store: SecureDataStore
    private let lock = NSLock()
    private var cached: StoredSession?
    private var loaded = false

    public init(store: SecureDataStore) {
        self.store = store
    }

    /// 固定在某个会话上的只读快照（内存存储，不碰钥匙串）：发起时的请求始终带这份会话，
    /// 之后即使用户切换账号，在途请求也不会改用新账号的 Cookie。
    public init(pinned session: StoredSession) {
        store = InMemorySecureDataStore()
        cached = session
        loaded = true
    }

    /// 读取并校验会话是否属于 `serverUrl`。不匹配时不清除（交给用户显式退出），但不返回给调用方。
    public func load(expectedServerUrl: String, now: Date = Date()) -> SessionLoadState {
        lock.lock(); defer { lock.unlock() }
        let raw: Data?
        do {
            raw = try store.read()
        } catch {
            return .invalid((error as? LocalizedError)?.errorDescription ?? "读取钥匙串失败")
        }
        loaded = true
        guard let data = raw, !data.isEmpty else {
            cached = nil
            return .notFound
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        guard var session = try? decoder.decode(StoredSession.self, from: data) else {
            cached = nil
            return .invalid("钥匙串中的登录信息已损坏，请重新授权登录")
        }
        guard !expectedServerUrl.isEmpty, session.serverUrl == expectedServerUrl else {
            cached = nil
            return .invalid("已保存的登录属于其他服务器地址，请重新授权登录")
        }
        session.cookies = session.cookies.filter { !$0.isExpired(at: now) }
        guard !session.cookies.isEmpty else {
            cached = nil
            return .invalid("登录已过期，请重新授权登录")
        }
        cached = session
        return .loaded(session)
    }

    public var current: StoredSession? {
        lock.lock(); defer { lock.unlock() }
        return cached
    }

    public var hasSession: Bool { current != nil }

    public func save(_ session: StoredSession) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let data = try encoder.encode(session)
        lock.lock(); defer { lock.unlock() }
        try store.write(data)
        cached = session
        loaded = true
    }

    /// 服务端响应里续期 / 删除 Cookie 时合并回钥匙串；无变化则不写。
    public func absorb(setCookieHeaders: [String], requestURL: URL, now: Date = Date()) throws {
        guard !setCookieHeaders.isEmpty, let existing = current else { return }
        let incoming = CookieJar.parseAll(setCookieHeaders, requestURL: requestURL, now: now)
        guard !incoming.isEmpty else { return }
        var updated = existing
        updated.cookies = CookieJar.merge(existing: existing.cookies, incoming: incoming, now: now)
        guard updated.cookies != existing.cookies else { return }
        if updated.cookies.isEmpty {
            try clear()
        } else {
            try save(updated)
        }
    }

    /// 退出登录：必须真正删除钥匙串条目，失败时抛错而不是假装已退出。
    public func clear() throws {
        lock.lock(); defer { lock.unlock() }
        cached = nil
        try store.delete()
    }

    /// 比较并清除（原子）：只有当前会话仍是 `expected` 时才删除；已被新的登录替换则什么都不做并返回 false。
    /// 旧的退出 / 401 处理晚到时，绝不会误删刚建立的新登录。
    @discardableResult
    public func clear(ifMatching expected: StoredSession) throws -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let current = cached, StoredSession.sameLogin(current, expected) else { return false }
        cached = nil
        try store.delete()
        return true
    }

    /// 比较并保存（原子）：`shouldCommit` 在持锁状态下判定（例如本次授权仍是最新一次），不满足就不写钥匙串。
    @discardableResult
    public func save(_ session: StoredSession, if shouldCommit: () -> Bool) throws -> Bool {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let data = try encoder.encode(session)
        lock.lock(); defer { lock.unlock() }
        guard shouldCommit() else { return false }
        try store.write(data)
        cached = session
        loaded = true
        return true
    }

    /// 主窗口 WebView 续期写回（比较并替换，原子）：只有钥匙串里仍是 `expected` 这次登录时才换上新 Cookie，
    /// 返回写入后的会话；已退出或已被新的登录替换时什么都不做并返回 nil。空 Cookie 一律拒绝（登出走 `clear(ifMatching:)`）。
    public func replaceCookies(ifMatching expected: StoredSession, with cookies: [StoredCookie], now: Date = Date()) throws -> StoredSession? {
        guard !cookies.isEmpty else { return nil }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        lock.lock(); defer { lock.unlock() }
        guard let current = cached, StoredSession.sameLogin(current, expected) else { return nil }
        var updated: StoredSession = current
        updated.cookies = cookies
        updated.savedAt = now
        let data: Data = try encoder.encode(updated)
        try store.write(data)
        cached = updated
        loaded = true
        return updated
    }

    /// 重试删除上一次没删掉的会话：直接读取存储里实际保存的内容（内存缓存可能已清空），
    /// 只有它仍是 `expected` 这场登录时才删除并返回 true；存储里已是新的登录或已为空则什么都不做。
    @discardableResult
    public func deleteStoredSession(matching expected: StoredSession) throws -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let data = try store.read(), !data.isEmpty else { return false }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        guard let stored = try? decoder.decode(StoredSession.self, from: data) else {
            throw MikanHubError.keychain("钥匙串中的登录信息无法读取，无法确认是否应删除")
        }
        guard StoredSession.sameLogin(stored, expected) else { return false }
        if let cachedSession = cached, StoredSession.sameLogin(cachedSession, expected) {
            cached = nil
        }
        try store.delete()
        return true
    }

    public func cookieHeader(for url: URL, now: Date = Date()) -> String? {
        guard let s = current else { return nil }
        return CookieJar.cookieHeader(for: url, cookies: s.cookies, now: now)
    }
}
