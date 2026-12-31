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

    public func cookieHeader(for url: URL, now: Date = Date()) -> String? {
        guard let s = current else { return nil }
        return CookieJar.cookieHeader(for: url, cookies: s.cookies, now: now)
    }
}
