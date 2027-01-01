import Foundation

public enum DropConnectionState: Equatable, Sendable {
    case signedOut
    case connecting
    case connected
    case reconnecting(retryIn: TimeInterval, reason: String)
    case deviceRemoved
}

public struct IncomingDelivery: Equatable, Sendable {
    public let item: DropItem
    public let localFileURL: URL?
    public let downloadError: String?

    public init(item: DropItem, localFileURL: URL?, downloadError: String?) {
        self.item = item
        self.localFileURL = localFileURL
        self.downloadError = downloadError
    }
}

public enum DropSyncUpdate: Equatable, Sendable {
    case state(DropConnectionState)
    case directory(DropDirectory)
    case directoryFailed(String)
    case inbox([DropItem])
    case incoming(IncomingDelivery)
    case deleted(String)
    /// 离线补收触达服务端上限：更早的条目可能没补收到，需要明确告诉用户。
    case catchUpTruncated(limit: Int)
    /// 当前凭据已确认失效。有复核能力时只在复核返回 `.endSession` 之后发出——复核方此时已同步结束了会话，
    /// 这条更新只是通知；没有复核能力时 App 应结束会话。
    case unauthorized
    /// 401 后用当前凭据复核时复核请求本身失败（离线等）。`syncWillRetry`：终止性 401 为 true（引擎按退避自动重试）；
    /// 目录刷新的 401 为 false（订阅照常运行，只是这次设备列表没有刷新，不会自动重试复核）。
    case credentialRecheckFailed(reason: String, syncWillRetry: Bool)
    /// 本机已被服务端移除，同步已停止。停用状态写盘失败时 `persistError` 带上原因，与移除事件一次性投递，
    /// App 只需处理这一条事件：清理状态后给出一条完整告警，不会被拆成两条互相覆盖。
    case deviceRemoved(persistError: String?)
}

/// 已通知记录的持久化（JSON，放在 Application Support，不含任何内容正文）。
public struct LedgerState: Codable, Equatable, Sendable {
    public var baselineDone: Bool
    public var entries: [NotifiedLedger.Entry]

    public init(baselineDone: Bool = false, entries: [NotifiedLedger.Entry] = []) {
        self.baselineDone = baselineDone
        self.entries = entries
    }
}

public protocol LedgerPersistence: AnyObject, Sendable {
    func loadLedger() -> LedgerState
    func saveLedger(_ state: LedgerState)
}

public final class InMemoryLedgerPersistence: LedgerPersistence, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: LedgerState

    public init(_ state: LedgerState = LedgerState()) { stored = state }

    public var state: LedgerState {
        lock.lock(); defer { lock.unlock() }
        return stored
    }

    public func loadLedger() -> LedgerState { state }

    public func saveLedger(_ state: LedgerState) {
        lock.lock(); defer { lock.unlock() }
        stored = state
    }
}

public final class FileLedgerPersistence: LedgerPersistence, @unchecked Sendable {
    let url: URL
    private let lock = NSLock()

    public init(url: URL) { self.url = url }

    public func loadLedger() -> LedgerState {
        lock.lock(); defer { lock.unlock() }
        guard let data = try? Data(contentsOf: url) else { return LedgerState() }
        let d = JSONDecoder()
        d.dateDecodingStrategy = .secondsSince1970
        return (try? d.decode(LedgerState.self, from: data)) ?? LedgerState()
    }

    public func saveLedger(_ state: LedgerState) {
        lock.lock(); defer { lock.unlock() }
        let e = JSONEncoder()
        e.dateEncodingStrategy = .secondsSince1970
        guard let data = try? e.encode(state) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: [.atomic])
    }
}

/// 收件同步引擎：登记本机 → 拉设备目录 → 连上 SSE → 收到 `ready` 后补收一次（`direction=incoming`，按 ID 去重）。
/// 先订阅、后补收：补收期间新到的条目已经在 SSE 缓冲里，不存在漏收窗口；断线指数退避，每次重连同样「先订阅后补收」。
/// 401：注入了 `recheckCredentials` 时先用当前凭据复核——通过就留在同一个循环里按退避重连（保留登记进度、
/// 收件记录与退避计数，任何时刻只有一条订阅），确认失效才通知 App 并停止；未注入时直接停止。
/// 目录刷新的 401 不会停止订阅，只在复核确认失效时通知 App。本机被服务端移除（`device_removed` 或 404 `device_not_registered`）时持久化停用并停止，重启也不会自动重新登记。
/// 所有可变状态都由同一把锁保护，可安全地在任务间共享。
public final class DropSyncEngine: @unchecked Sendable {
    public let client: DropClient
    private let configStore: ConfigStore
    private let ledger: NotifiedLedger
    private let persistence: LedgerPersistence
    private let sleeper: @Sendable (TimeInterval) async throws -> Void
    /// 用当前凭据复核登录（参数为本次复核的第几次尝试，从 1 开始）。
    private let recheckCredentials: (@Sendable (Int) async -> UnauthorizedRecheckVerdict)?
    private let now: @Sendable () -> Date
    /// 目录在这段时间内视为新鲜（拖放直发只信任新鲜且最近一次刷新成功的目录）。
    public let directoryFreshness: TimeInterval
    public let catchUpLimit: Int
    /// 是否允许新建登记：只有用户刚刚亲自完成授权登录时为 true。
    /// 冷启动恢复旧会话时为 false：先核验本机仍在服务端登记，不在就停用，绝不悄悄重建设备。
    public let allowRegistration: Bool

    private let lock = NSLock()
    private var baselineDone: Bool
    private var latestDirectory: DropDirectory?
    private var directoryLoadedAt: Date?
    private var lastRefreshFailed = false
    private var updateHandler: @Sendable (DropSyncUpdate) -> Void = { _ in }

    public init(
        client: DropClient,
        configStore: ConfigStore,
        ledger: NotifiedLedger = NotifiedLedger(),
        persistence: LedgerPersistence,
        directoryFreshness: TimeInterval = 120,
        catchUpLimit: Int = DropClient.maxIncomingLimit,
        allowRegistration: Bool = true,
        sleeper: @escaping @Sendable (TimeInterval) async throws -> Void = { s in try await Task.sleep(nanoseconds: UInt64(max(0, s) * 1_000_000_000)) },
        recheckCredentials: (@Sendable (Int) async -> UnauthorizedRecheckVerdict)? = nil,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.recheckCredentials = recheckCredentials
        self.now = now
        self.client = client
        self.configStore = configStore
        self.ledger = ledger
        self.persistence = persistence
        self.directoryFreshness = directoryFreshness
        self.catchUpLimit = catchUpLimit
        self.allowRegistration = allowRegistration
        self.sleeper = sleeper
        let saved = persistence.loadLedger()
        ledger.restore(saved.entries)
        baselineDone = saved.baselineDone
    }

    /// 更新回调（任意线程调用；App 层自行切回主线程）。
    public var onUpdate: @Sendable (DropSyncUpdate) -> Void {
        get {
            lock.lock(); defer { lock.unlock() }
            return updateHandler
        }
        set {
            lock.lock(); defer { lock.unlock() }
            updateHandler = newValue
        }
    }

    private func emit(_ update: DropSyncUpdate) {
        onUpdate(update)
    }

    public var directory: DropDirectory? {
        lock.lock(); defer { lock.unlock() }
        return latestDirectory
    }

    /// 只有最近一次刷新成功、且在新鲜期内的目录才算可信。
    public var isDirectoryFresh: Bool {
        lock.lock(); defer { lock.unlock() }
        guard !lastRefreshFailed, let at = directoryLoadedAt else { return false }
        return Date().timeIntervalSince(at) <= directoryFreshness
    }

    /// 常驻循环，直到任务被取消、401 或本机被移除。
    public func run() async {
        if configStore.load().deviceDisabled {
            emit(.deviceRemoved(persistError: nil))
            return
        }
        var backoff = ReconnectBackoff()
        var registered = false
        emit(.state(.connecting))
        while !Task.isCancelled {
            let cfg = configStore.load()
            // 本轮订阅补收成功的时刻；只有补收成功过的订阅才有资格清零退避。
            var caughtUpAt: Date? = nil
            // 本轮订阅断开的时刻：在任何复核开始之前记下，稳定时长不含复核耗时。
            var disconnectedAt: Date? = nil
            var endedWithError: Bool = false
            do {
                if !registered {
                    if allowRegistration {
                        try await client.registerDevice(deviceId: cfg.deviceId, deviceName: cfg.deviceName)
                    } else {
                        // 冷启动恢复：只核验，不登记。服务端设备列表里没有本机 = 已被移除（可能是离线期间）
                        let dir = try await client.fetchDirectory(currentDeviceId: cfg.deviceId)
                        storeDirectory(dir)
                        emit(.directory(dir))
                        guard dir.myDevices.contains(where: { $0.id == cfg.deviceId }) else {
                            markDeviceRemoved()
                            return
                        }
                    }
                    registered = true
                }
                await refreshDirectory()
                // 目录刷新的 401 复核若确认失效，App 已同步取消本任务：不再建立事件流（review R6-01）。
                if Task.isCancelled { return }
                let outcome = try await streamEvents(deviceId: cfg.deviceId) { caughtUpAt = self.now() }
                disconnectedAt = now()
                switch outcome {
                case .deviceRemoved:
                    markDeviceRemoved()
                    return
                case .ended:
                    break
                }
            } catch is CancellationError {
                return
            } catch let e as MikanHubError where e.isUnauthorized {
                disconnectedAt = now()
                endedWithError = true
                if await stopAfterUnauthorized() {
                    return
                }
            } catch let e as MikanHubError where DropSyncEngine.isDeviceGone(e) {
                markDeviceRemoved()
                return
            } catch {
                // 网络错误等：走退避
                disconnectedAt = now()
                endedWithError = true
            }
            if Task.isCancelled { return }
            if let connectedAt = caughtUpAt, let endedAt = disconnectedAt,
               ReconnectBackoff.shouldReset(endedWithError: endedWithError, connectedFor: endedAt.timeIntervalSince(connectedAt)) {
                backoff.reset()
            }
            let delay = backoff.nextDelay()
            emit(.state(.reconnecting(retryIn: delay, reason: "连接已断开，正在重连…")))
            do {
                try await sleeper(delay)
            } catch {
                return
            }
        }
    }

    /// 终止性 401（登记、订阅、补收、自动下载）：有复核能力时用当前凭据复核。通过就返回 false，由 `run()` 在同一个循环里
    /// 按退避重连（不清零退避、不丢登记进度）；复核请求失败时提示并按复核退避重试；确认失效才通知 App 并返回 true（停止）。
    private func stopAfterUnauthorized() async -> Bool {
        guard let recheck = recheckCredentials else {
            emit(.unauthorized)
            emit(.state(.signedOut))
            return true
        }
        var attempt: Int = 1
        while !Task.isCancelled {
            let verdict: UnauthorizedRecheckVerdict = await recheck(attempt)
            switch verdict {
            case .resumeSync:
                return false
            case .endSession:
                emit(.unauthorized)
                emit(.state(.signedOut))
                return true
            case let .retry(after, reason):
                emit(.credentialRecheckFailed(reason: reason, syncWillRetry: true))
                emit(.state(.reconnecting(retryIn: after, reason: "正在确认登录状态…")))
                do {
                    try await sleeper(after)
                } catch {
                    return true
                }
                attempt += 1
            }
        }
        return true
    }

    /// 非终止性 401（目录刷新）：订阅仍在运行，不重启任何东西；只有复核确认当前凭据失效才通知 App 结束会话。
    private func recheckAfterNonTerminalUnauthorized() async {
        guard let recheck = recheckCredentials else {
            emit(.unauthorized)
            return
        }
        let verdict: UnauthorizedRecheckVerdict = await recheck(1)
        switch verdict {
        case .resumeSync:
            break
        case .endSession:
            emit(.unauthorized)
        case let .retry(_, reason):
            emit(.credentialRecheckFailed(reason: reason, syncWillRetry: false))
        }
    }

    /// 服务端 `GET /api/drop/events` 对未登记 / 已被移除的设备返回 404 `device_not_registered`。
    static func isDeviceGone(_ e: MikanHubError) -> Bool {
        if case let .api(status, code, _) = e {
            return status == 404 && code == "device_not_registered"
        }
        return false
    }

    /// 持久化停用：重启后 `run()` 直接停在「本机已被移除」，只有用户重新授权登录才会清除。
    private func markDeviceRemoved() {
        var persistError: String?
        do {
            try configStore.update { $0.deviceDisabled = true }
        } catch {
            // 写盘失败绝不静默：本次仍然停止，并把原因随移除事件一起交给 App
            persistError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
        emit(.deviceRemoved(persistError: persistError))
    }

    enum StreamOutcome {
        case ended
        case deviceRemoved
    }

    /// `onCaughtUp`：收到 `ready` 且补收成功之后才调用（补收失败不算一次完整的订阅）。
    func streamEvents(deviceId: String, onCaughtUp: () -> Void) async throws -> StreamOutcome {
        let req = try client.eventsRequest(currentDeviceId: deviceId)
        var parser = SSEParser()
        var outcome = StreamOutcome.ended
        let resp = try await client.apiClient.transport.stream(req) { line in
            guard let event = parser.feed(line) else { return .proceed }
            switch event {
            case .ready:
                self.emit(.state(.connected))
                // 订阅已建立：此刻补收，补收期间到达的新条目留在 SSE 缓冲里稍后处理，并按 ID 去重
                try await self.catchUp()
                onCaughtUp()
            case let .deviceRemoved(removedId):
                if removedId == nil || removedId == deviceId {
                    outcome = .deviceRemoved
                    return .stop
                }
            default:
                try await self.process(event)
            }
            return .proceed
        }
        guard resp.isSuccess else {
            throw MikanHubError.fromResponse(status: resp.status, body: resp.body)
        }
        return outcome
    }

    /// 单个 SSE 事件的处理（单测直接调用）。自动下载遇到 401 会抛出，由 `run()` 停止同步并通知 App 清理会话。
    public func process(_ event: DropEvent) async throws {
        switch event {
        case let .drop(item):
            try await handleIncoming(item, notify: true)
        case let .delete(id):
            emit(.deleted(id))
        case .devicesChanged:
            await refreshDirectory()
        default:
            break
        }
    }

    public func refreshDirectory() async {
        let cfg = configStore.load()
        do {
            let dir = try await client.fetchDirectory(currentDeviceId: cfg.deviceId)
            storeDirectory(dir)
            emit(.directory(dir))
        } catch let e as MikanHubError {
            // 目录失败：保留旧目录仅供展示（不会把家人误判为已移除），但立即失去自动直发资格
            markDirectoryFailed()
            emit(.directoryFailed(e.errorDescription ?? "设备列表加载失败"))
            if e.isUnauthorized {
                await recheckAfterNonTerminalUnauthorized()
            }
        } catch {
            markDirectoryFailed()
            emit(.directoryFailed("设备列表加载失败：\(error.localizedDescription)"))
        }
    }

    /// 离线补收：首次运行只建立基线（列出但不弹通知，避免安装后一次性弹出历史传书），之后只通知新条目。
    public func catchUp() async throws {
        let cfg = configStore.load()
        let page = try await client.fetchIncoming(currentDeviceId: cfg.deviceId, limit: catchUpLimit)
        emit(.inbox(page.items))
        if page.truncated {
            emit(.catchUpTruncated(limit: page.limit))
        }
        let isBaseline = !isBaselineDone()
        // 旧条目先处理，通知顺序与时间顺序一致
        for item in page.items.sorted(by: { $0.createdAt < $1.createdAt }) {
            if isBaseline {
                ledger.remember(item.id)
            } else {
                try await handleIncoming(item, notify: true)
            }
        }
        if isBaseline {
            markBaselineDone()
        }
        persist()
    }

    func handleIncoming(_ item: DropItem, notify: Bool) async throws {
        let cfg = configStore.load()
        guard IncomingFilter.shouldNotify(item, currentDeviceId: cfg.deviceId) else {
            if item.outgoing { ledger.remember(item.id) }
            return
        }
        guard ledger.markIfNew(item.id) else { return }
        persist()
        guard notify else { return }
        if item.isFile && cfg.autoDownloadFiles {
            let dir = URL(fileURLWithPath: cfg.downloadDirectory.isEmpty ? AppConfig.defaultDownloadDirectory() : cfg.downloadDirectory, isDirectory: true)
            do {
                let local = try await client.download(item: item, to: dir)
                emit(.incoming(IncomingDelivery(item: item, localFileURL: local, downloadError: nil)))
            } catch let e as MikanHubError where e.isUnauthorized {
                // 登录已失效：撤销「已处理」记录（重新登录后还能收到这条），交给 run() 停止同步并清理会话
                ledger.forget(item.id)
                persist()
                throw e
            } catch {
                let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                emit(.incoming(IncomingDelivery(item: item, localFileURL: nil, downloadError: msg)))
            }
        } else {
            emit(.incoming(IncomingDelivery(item: item, localFileURL: nil, downloadError: nil)))
        }
    }

    /// 自己刚发出的条目先登记，SSE 回声不会再弹「收到」。
    public func rememberSent(_ item: DropItem) {
        ledger.remember(item.id)
        persist()
    }

    // 以下同步小方法负责加锁：NSLock 不能在 async 上下文中直接调用
    private func storeDirectory(_ dir: DropDirectory) {
        lock.lock(); defer { lock.unlock() }
        latestDirectory = dir
        directoryLoadedAt = Date()
        lastRefreshFailed = false
    }

    private func markDirectoryFailed() {
        lock.lock(); defer { lock.unlock() }
        lastRefreshFailed = true
    }

    private func isBaselineDone() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return baselineDone
    }

    private func markBaselineDone() {
        lock.lock(); defer { lock.unlock() }
        baselineDone = true
    }

    private func persist() {
        let done = isBaselineDone()
        persistence.saveLedger(LedgerState(baselineDone: done, entries: ledger.snapshot()))
    }
}
