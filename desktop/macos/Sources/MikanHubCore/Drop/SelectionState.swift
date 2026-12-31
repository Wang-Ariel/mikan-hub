import Foundation

/// 发送目标的状态机（纯值类型，App 层只负责展示）：
/// - 只在「从未有过选择」时，才用经护栏确认仍可用的「上次发送」做预选；
/// - 用户手选的目标消失：清空选择并给出明确警告，之后**不会**再自动回填任何历史目标，直到用户重新手选；
/// - 目录刷新失败：保留旧列表供展示，但立即失去「自动直发」资格，拖放 / 快速操作一律要求用户确认。
public struct TargetSelectionState: Equatable, Sendable {
    public private(set) var selected: DropTarget?
    public private(set) var isManual = false
    public private(set) var warning: String?
    /// 最近一次目录刷新是否成功（失败后旧列表只用于展示）。
    public private(set) var directoryTrusted = false
    /// 某个选择消失后锁住自动预选，防止把「上次发送」偷偷换回来。
    public private(set) var autoSelectLocked = false

    public init() {}

    public mutating func reset() {
        self = TargetSelectionState()
    }

    /// 用户在选择器里亲手选择。
    public mutating func select(_ target: DropTarget) {
        selected = target
        isManual = true
        warning = nil
        autoSelectLocked = false
    }

    /// 目录刷新成功后重新核对当前选择。
    public mutating func directoryRefreshed(_ directory: DropDirectory, remembered: SavedDropTarget?) {
        directoryTrusted = true
        if let current = selected {
            let check = TargetSelectionGuard.resolve(current.toSaved(), in: directory)
            if let fresh = check.target {
                selected = fresh
                if isManual { warning = nil }
                return
            }
            let who = current.kind == .familyMember ? "家人" : "设备"
            warning = "你选择的\(who)「\(current.displayName)」已消失或被移除，请重新选择发送目标（不会自动改发给其他设备或家人）。"
            selected = nil
            isManual = false
            autoSelectLocked = true
            return
        }
        guard !autoSelectLocked else { return }
        let resolution = TargetSelectionGuard.resolve(remembered, in: directory)
        selected = resolution.target
        isManual = false
        warning = resolution.warning
        if resolution.previousTargetMissing { autoSelectLocked = true }
    }

    /// 目录刷新失败：保留当前展示，但取消自动直发资格。
    public mutating func directoryFailed(_ message: String) {
        directoryTrusted = false
        warning = "设备列表刷新失败（\(message)），拖放与快速操作将先让你确认目标再发送。"
    }

    /// 拖放 / Finder 快速操作的决策：只有「未手选 + 目录可信且新鲜 + 上次目标仍可用」才直接发送。
    public func planDrop(remembered: SavedDropTarget?, directory: DropDirectory?, directoryFresh: Bool) -> SendPlan {
        guard directoryTrusted, directoryFresh, let dir = directory else {
            return .chooseTarget(warning: "设备列表尚未刷新成功，请确认发送目标后再发送。")
        }
        if isManual, selected != nil {
            // 不覆盖用户手选：打开面板让用户确认（默认仍是手选的目标）
            return .chooseTarget(warning: nil)
        }
        if autoSelectLocked {
            return .chooseTarget(warning: warning ?? "请先选择发送目标。")
        }
        return SendPlanner.plan(remembered: remembered, directory: dir, directoryFresh: true)
    }
}

/// 会话代际：登录、换账号、退出、401 时推进；异步任务带着发起时的令牌，回来时若已过期就丢弃结果，
/// 绝不把旧账号的收件、目录或发送结果写进新账号的界面。
public final class SessionEpoch: @unchecked Sendable {
    public struct Token: Equatable, Sendable {
        public let generation: UInt64
        public let identity: String
    }

    private let lock = NSLock()
    private var generation: UInt64 = 0
    private var identity = ""

    public init() {}

    /// 开始新的会话（identity = 服务器|用户 ID），之前所有令牌失效。
    @discardableResult
    public func begin(identity: String) -> Token {
        lock.lock(); defer { lock.unlock() }
        generation &+= 1
        self.identity = identity
        return Token(generation: generation, identity: identity)
    }

    /// 结束当前会话（退出 / 401 / 本机被移除），之前所有令牌失效。
    @discardableResult
    public func invalidate() -> Token {
        lock.lock(); defer { lock.unlock() }
        generation &+= 1
        identity = ""
        return Token(generation: generation, identity: "")
    }

    public var current: Token {
        lock.lock(); defer { lock.unlock() }
        return Token(generation: generation, identity: identity)
    }

    public func isCurrent(_ token: Token) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return token.generation == generation && token.identity == identity && !identity.isEmpty
    }
}

/// 发送入口的串行闸门：同一时刻只允许一次发送，重复点击 / 拖放不会并发重入。
public final class SendGate: @unchecked Sendable {
    private let lock = NSLock()
    private var busy = false

    public init() {}

    public var isBusy: Bool {
        lock.lock(); defer { lock.unlock() }
        return busy
    }

    /// 成功进入返回 true；已在发送中返回 false（调用方应提示「正在发送」）。
    public func tryEnter() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if busy { return false }
        busy = true
        return true
    }

    public func leave() {
        lock.lock(); defer { lock.unlock() }
        busy = false
    }
}

public struct SendFailure: Equatable, Sendable {
    public let url: URL
    public let reason: String
    public let unauthorized: Bool

    public init(url: URL, reason: String, unauthorized: Bool) {
        self.url = url
        self.reason = reason
        self.unauthorized = unauthorized
    }
}

public struct SendBatchResult: Equatable, Sendable {
    public var sent: [URL]
    public var failed: [SendFailure]

    public init(sent: [URL] = [], failed: [SendFailure] = []) {
        self.sent = sent
        self.failed = failed
    }

    public var unauthorized: Bool { failed.contains { $0.unauthorized } }
    /// 需要保留给用户重试的只有失败项，已成功的绝不再发。
    public var retryItems: [URL] { failed.map(\.url) }
}

/// 逐项发送并分别记录结果；401 之后的项不再尝试（直接记为未发送），其余失败不影响后续项。
/// 每一项发送前都会检查 `shouldContinue`（会话是否仍是发起时那一个）与任务取消：切换账号 / 退出后剩余项一律不发。
public enum SendBatch {
    public static let sessionChangedReason = "未发送：账号已切换、已退出或发送已取消"

    public static func run(_ items: [URL], shouldContinue: () -> Bool = { true }, send: (URL) async throws -> Void) async -> SendBatchResult {
        var result = SendBatchResult()
        var stopReason: String?
        for url in items {
            if stopReason == nil, Task.isCancelled || !shouldContinue() {
                stopReason = sessionChangedReason
            }
            if let reason = stopReason {
                result.failed.append(SendFailure(url: url, reason: reason, unauthorized: false))
                continue
            }
            do {
                try await send(url)
                result.sent.append(url)
            } catch {
                let e = error as? MikanHubError
                let unauthorized = e?.isUnauthorized == true
                let reason = e?.errorDescription ?? error.localizedDescription
                result.failed.append(SendFailure(url: url, reason: reason, unauthorized: unauthorized))
                if unauthorized {
                    stopReason = "未发送：登录已失效"
                }
            }
        }
        return result
    }
}

/// 拖放收件：每个拖入项都必须成功解析为本地文件 URL，任何一项失败都整体阻断（绝不只发一部分）。
public enum DropIntake {
    public enum Outcome: Equatable, Sendable {
        case accepted([URL])
        case rejected(String)
    }

    public static func evaluate(expected: Int, received: [URL?]) -> Outcome {
        guard expected > 0 else { return .rejected("没有可发送的文件") }
        let urls = received.compactMap { $0 }.filter { $0.isFileURL }
        guard received.count == expected, urls.count == expected else {
            let failedCount = max(expected - urls.count, 1)
            return .rejected("拖入的 \(expected) 项中有 \(failedCount) 项无法读取为本地文件（可能是网页图片、云端未下载的文件或其他应用的内容），本次已全部取消，请改用「选文件」或先保存到本地再拖入")
        }
        return .accepted(urls)
    }
}
