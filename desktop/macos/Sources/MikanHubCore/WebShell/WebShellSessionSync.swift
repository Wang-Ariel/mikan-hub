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

/// 同步引擎或某个请求收到 401、但不能确定用的是当前凭据时（例如主窗刚续期并就地轮换了凭据），
/// 用当前凭据调 `GET /api/family/me` 复核后的处置。
public enum UnauthorizedRecheckVerdict: Equatable, Sendable {
    /// 当前凭据仍有效：如果同步引擎因这次 401 停止了，用同一个客户端（当前凭据）重新订阅。
    case resumeSync
    /// 当前凭据也已失效（或已换成别的账号）：结束会话。
    case endSession
    /// 复核请求本身失败（离线、服务器错误）：提示用户并在退避后重试，不结束会话也不假装已恢复。
    case retry(after: TimeInterval, reason: String)
}

public enum UnauthorizedRecheck {
    public static let maxBackoff: TimeInterval = 60

    /// 第 1 次失败后 2 秒，之后翻倍，最长 60 秒。
    public static func backoff(attempt: Int) -> TimeInterval {
        let exponent: Int = max(0, min(attempt - 1, 5))
        let delay: TimeInterval = 2 * pow(2, Double(exponent))
        return min(maxBackoff, delay)
    }

    public static func verdict(result: Result<SessionCheckResult, Error>, expectedUserId: String?, attempt: Int) -> UnauthorizedRecheckVerdict {
        switch result {
        case .success(let check):
            guard check.authenticated else { return .endSession }
            if let expected = expectedUserId, let actual = check.userId, expected != actual {
                return .endSession
            }
            return .resumeSync
        case .failure(let error):
            if let apiError = error as? MikanHubError, apiError.isUnauthorized {
                return .endSession
            }
            let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return .retry(after: backoff(attempt: attempt), reason: reason)
        }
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
    /// 读取或核验期间又发生了变化，这一轮没有产生任何副作用，需要再同步一次。
    case superseded
    /// 网页里的 Cookie 作用域或保护属性与登录会话不符，已拒绝写回：钥匙串保留原会话，需要让用户知道。
    case rejected(String)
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

    /// `pendingCleanup`：之前某次网页内登出 / 换账号时钥匙串删除失败、重试仍失败的原因（与主窗是否还在无关）。
    public static func decision(after outcome: WebShellFlushOutcome, pendingCleanup: String? = nil) -> WebShellQuitDecision {
        if let cleanup = pendingCleanup {
            return .askUser("钥匙串中仍保留着已在主窗口退出的登录：\(cleanup)")
        }
        switch outcome {
        case .synced:
            return .quit
        case .superseded:
            return .askUser("主窗口中的登录状态仍在变化，尚未确认已同步到钥匙串。")
        case .rejected(let reason):
            return .askUser("主窗口中的登录变化已被拒绝保存（\(reason)），钥匙串仍是原来的登录。")
        case .failed(let reason):
            return .askUser("主窗口中的登录状态未能同步到钥匙串：\(reason)")
        }
    }
}

/// 主窗口 WebView 里的会话因何结束。
public enum WebShellSessionEndReason: Equatable, Sendable {
    /// 网页内登出（会话 Cookie 消失）。
    case webSignedOut
    /// 续期核验发现 Cookie 属于另一个账号。
    case accountChanged
    /// 续期核验时服务端已不认可该登录。
    case serverSignedOut
}

/// 把核实过的续期写回钥匙串的结果。
public enum WebShellCommitResult: Equatable, Sendable {
    case committed(StoredSession)
    /// 钥匙串里已不是这场登录（已退出、已被别处替换），什么都没写。
    case stale
    case failed(String)
}

/// 主窗口与菜单栏之间的会话动作，由 App 层实现（钥匙串、原生客户端、界面）。
public struct WebShellSessionHooks {
    /// 读取 WebView 当前全部 Cookie。
    public var readCookies: @MainActor () async -> [WebCookieRecord]
    /// 用候选会话调 `GET /api/family/me`。
    public var verify: @MainActor (StoredSession) async throws -> SessionCheckResult
    /// 菜单栏当前是否仍是 `baseline` 这场登录。
    public var isCurrentLogin: @MainActor (StoredSession) -> Bool
    /// 同步写回续期（钥匙串 + 原生客户端凭据）。
    public var commitRenewal: @MainActor ([StoredCookie], StoredSession) -> WebShellCommitResult
    /// 同步结束会话（菜单栏退出、清除钥匙串）；返回 nil 表示钥匙串已清除，否则为失败原因。
    public var endSession: @MainActor (StoredSession, WebShellSessionEndReason) -> String?
    public var now: @MainActor () -> Date

    public init(
        readCookies: @escaping @MainActor () async -> [WebCookieRecord],
        verify: @escaping @MainActor (StoredSession) async throws -> SessionCheckResult,
        isCurrentLogin: @escaping @MainActor (StoredSession) -> Bool,
        commitRenewal: @escaping @MainActor ([StoredCookie], StoredSession) -> WebShellCommitResult,
        endSession: @escaping @MainActor (StoredSession, WebShellSessionEndReason) -> String?,
        now: @escaping @MainActor () -> Date
    ) {
        self.readCookies = readCookies
        self.verify = verify
        self.isCurrentLogin = isCurrentLogin
        self.commitRenewal = commitRenewal
        self.endSession = endSession
        self.now = now
    }
}

/// 一轮 WebView → 钥匙串的同步：读取、比对、（续期时）向服务端核实账号，最后提交副作用。
/// 每个 await 之后都重新核对代次：被新的 Cookie 变化或立即同步取代的一轮返回 `.superseded`，
/// 且「最后一次核对」与写回 / 清除在同一段不含 await 的主线程代码里完成，中间不会插入其他事件。
@MainActor
public final class WebShellCookieSyncCoordinator {
    public private(set) var baseline: StoredSession
    public let serverUrl: URL
    private let hooks: WebShellSessionHooks
    private var sequencer: WebCookieSyncSequencer = WebCookieSyncSequencer()

    public init(baseline: StoredSession, serverUrl: URL, hooks: WebShellSessionHooks) {
        self.baseline = baseline
        self.serverUrl = serverUrl
        self.hooks = hooks
    }

    /// WebView 的 Cookie 变了（或要立即同步）：领取新代次，之前所有进行中的轮次都作废。
    public func noteChange() -> UInt64 {
        sequencer.next()
    }

    public func isCurrent(_ generation: UInt64) -> Bool {
        sequencer.isCurrent(generation)
    }

    public func run(generation: UInt64) async -> WebShellFlushOutcome {
        guard sequencer.isCurrent(generation) else { return .superseded }
        let records: [WebCookieRecord] = await hooks.readCookies()
        guard sequencer.isCurrent(generation) else { return .superseded }
        let now: Date = hooks.now()
        let decision: WebCookieSyncDecision = WebCookieBridge.reconcile(session: baseline, webCookies: records, serverUrl: serverUrl, now: now)
        switch decision {
        case .unchanged:
            return .synced
        case .rejected(let reason):
            return .rejected(reason)
        case .loggedOut:
            return end(.webSignedOut)
        case .renewed(let cookies):
            var candidate: StoredSession = baseline
            candidate.cookies = cookies
            let check: SessionCheckResult
            do {
                check = try await hooks.verify(candidate)
            } catch {
                guard sequencer.isCurrent(generation) else { return .superseded }
                let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                return .failed("无法向服务器核实主窗口中的新登录（\(reason)），本次续期没有写入钥匙串")
            }
            // 最后一次核对：从这里到副作用之间没有 await。
            guard sequencer.isCurrent(generation) else { return .superseded }
            switch WebShellRenewal.verdict(baseline: baseline, check: check) {
            case .commit:
                guard hooks.isCurrentLogin(baseline) else { return .synced }
                switch hooks.commitRenewal(cookies, baseline) {
                case .committed(let renewed):
                    baseline = renewed
                    return .synced
                case .stale:
                    return .synced
                case .failed(let reason):
                    return .failed(reason)
                }
            case .accountChanged:
                return end(.accountChanged)
            case .signedOut:
                return end(.serverSignedOut)
            case .unverifiable:
                return .failed("当前登录缺少用户标识，无法核实主窗口中的新登录是否属于同一账号，本次续期没有写入钥匙串")
            }
        }
    }

    private func end(_ reason: WebShellSessionEndReason) -> WebShellFlushOutcome {
        guard hooks.isCurrentLogin(baseline) else { return .synced }
        if let failure = hooks.endSession(baseline, reason) {
            return .failed(failure)
        }
        return .synced
    }
}
