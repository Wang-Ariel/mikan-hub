import Foundation

/// 主窗 WebView 续期写回钥匙串之前，用新 Cookie 调 `GET /api/family/me` 的核验结论。
public enum WebShellRenewalVerdict: Equatable, Sendable {
    /// 服务端确认仍是同一个用户：可以原子写回。
    case commit
    /// 新 Cookie 属于另一个账号：绝不能以原账号的身份保存，必须结束当前会话并要求重新授权。
    case accountChanged
    /// 新 Cookie 已不被服务端认可：按登出处理。
    case signedOut
    /// 原会话没有用户标识，无法核对账号：不写回，保持原会话。
    case unverifiable
}

public enum WebShellRenewal {
    public static func verdict(baseline: StoredSession, check: SessionCheckResult) -> WebShellRenewalVerdict {
        guard check.authenticated else { return .signedOut }
        guard let expected = baseline.userId, !expected.isEmpty else { return .unverifiable }
        guard let actual = check.userId, !actual.isEmpty else { return .unverifiable }
        return expected == actual ? .commit : .accountChanged
    }
}

/// 401 由哪份凭据触发决定是否结束会话：只有失败请求用的仍是当前这场登录（同一 Cookie 值）时才清除；
/// 续期前发出的旧请求晚到的 401 不能清掉已经续期的新会话。
public enum SessionCredentialPolicy {
    public static func unauthorizedEndsSession(failed: StoredSession?, current: StoredSession?) -> Bool {
        guard let current = current else { return false }
        guard let failed = failed else { return true }
        return StoredSession.sameLogin(failed, current)
    }
}

/// Cookie 同步的代次：每次调度 / 立即同步都领取新代次，挂起期间被更新的读取结果一律丢弃（乱序返回不会误判登出）。
public struct WebCookieSyncSequencer: Sendable, Equatable {
    public private(set) var latest: UInt64

    public init() {
        self.latest = 0
    }

    public mutating func next() -> UInt64 {
        latest &+= 1
        return latest
    }

    public func isCurrent(_ generation: UInt64) -> Bool {
        generation == latest
    }
}

/// 退出前立即同步一次 Cookie 的结果。
public enum WebShellFlushOutcome: Equatable, Sendable {
    /// 已处理完（无变化 / 已写回 / 已按登出清除）。
    case synced
    /// 读取期间又发生了变化，需要再同步一次。
    case superseded
    /// 写回或清除失败、核验失败或等待超时。
    case failed(String)
}

public enum WebShellQuitDecision: Equatable, Sendable {
    case quit
    /// 不能确认钥匙串与网页登录一致：询问用户是否仍要退出，绝不静默退出。
    case askUser(String)
}

public enum WebShellQuitPolicy {
    public static let maxFlushRounds: Int = 3

    public static func decision(after outcome: WebShellFlushOutcome) -> WebShellQuitDecision {
        switch outcome {
        case .synced:
            return .quit
        case .superseded:
            return .askUser("主窗口中的登录状态仍在变化，尚未确认已同步到钥匙串。")
        case .failed(let reason):
            return .askUser("主窗口中的登录状态未能同步到钥匙串：\(reason)")
        }
    }
}
