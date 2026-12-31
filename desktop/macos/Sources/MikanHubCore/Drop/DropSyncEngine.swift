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
}

public enum DropSyncUpdate: Equatable, Sendable {
    case state(DropConnectionState)
    case directory(DropDirectory)
    case directoryFailed(String)
    case inbox([DropItem])
    case incoming(IncomingDelivery)
    case deleted(String)
    case unauthorized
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

public protocol LedgerPersistence: AnyObject {
    func loadLedger() -> LedgerState
    func saveLedger(_ state: LedgerState)
}

public final class InMemoryLedgerPersistence: LedgerPersistence {
    public var state: LedgerState
    public init(_ state: LedgerState = LedgerState()) { self.state = state }
    public func loadLedger() -> LedgerState { state }
    public func saveLedger(_ state: LedgerState) { self.state = state }
}

public final class FileLedgerPersistence: LedgerPersistence {
    let url: URL
    public init(url: URL) { self.url = url }

    public func loadLedger() -> LedgerState {
        guard let data = try? Data(contentsOf: url) else { return LedgerState() }
        let d = JSONDecoder()
        d.dateDecodingStrategy = .secondsSince1970
        return (try? d.decode(LedgerState.self, from: data)) ?? LedgerState()
    }

    public func saveLedger(_ state: LedgerState) {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .secondsSince1970
        guard let data = try? e.encode(state) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: [.atomic])
    }
}

/// 收件同步引擎：登记本机 → 拉设备目录 → 离线补收（`direction=incoming`）→ 常驻 SSE；
/// 断线指数退避重连，每次重连前补收一次（SSE 断开期间的传书不会漏）；401 / 本机被移除时停止且不自动重新登记。
public final class DropSyncEngine {
    public let client: DropClient
    private let configStore: ConfigStore
    private let ledger: NotifiedLedger
    private let persistence: LedgerPersistence
    private let lock = NSLock()
    private var baselineDone: Bool
    private var latestDirectory: DropDirectory?
    private var directoryLoadedAt: Date?
    public var onUpdate: (DropSyncUpdate) -> Void = { _ in }
    public var sleeper: (TimeInterval) async throws -> Void = { s in try await Task.sleep(nanoseconds: UInt64(max(0, s) * 1_000_000_000)) }
    /// 目录在这段时间内视为新鲜（拖放即发只信任新鲜目录）。
    public var directoryFreshness: TimeInterval = 120

    public init(client: DropClient, configStore: ConfigStore, ledger: NotifiedLedger = NotifiedLedger(), persistence: LedgerPersistence) {
        self.client = client
        self.configStore = configStore
        self.ledger = ledger
        self.persistence = persistence
        let saved = persistence.loadLedger()
        ledger.restore(saved.entries)
        baselineDone = saved.baselineDone
    }

    public var directory: DropDirectory? {
        lock.lock(); defer { lock.unlock() }
        return latestDirectory
    }

    public var isDirectoryFresh: Bool {
        lock.lock(); defer { lock.unlock() }
        guard let at = directoryLoadedAt else { return false }
        return Date().timeIntervalSince(at) <= directoryFreshness
    }

    /// 常驻循环，直到任务被取消、401 或本机被移除。
    public func run() async {
        var backoff = ReconnectBackoff()
        var registered = false
        onUpdate(.state(.connecting))
        while !Task.isCancelled {
            let cfg = configStore.load()
            do {
                if !registered {
                    try await client.registerDevice(deviceId: cfg.deviceId, deviceName: cfg.deviceName)
                    registered = true
                }
                await refreshDirectory()
                try await catchUp()
                let outcome = try await streamEvents(deviceId: cfg.deviceId) { backoff.reset() }
                switch outcome {
                case .deviceRemoved:
                    onUpdate(.state(.deviceRemoved))
                    return
                case .ended:
                    break
                }
            } catch is CancellationError {
                return
            } catch let e as MikanHubError where e.isUnauthorized {
                onUpdate(.unauthorized)
                onUpdate(.state(.signedOut))
                return
            } catch let e as MikanHubError where e.httpStatus == 404 && registered {
                // 本机登记被清理（如长期未用）：下一轮重新登记
                registered = false
                _ = e
            } catch {
                // 网络错误等：走退避
            }
            if Task.isCancelled { return }
            let delay = backoff.nextDelay()
            onUpdate(.state(.reconnecting(retryIn: delay, reason: "连接已断开，正在重连…")))
            do {
                try await sleeper(delay)
            } catch {
                return
            }
        }
    }

    enum StreamOutcome {
        case ended
        case deviceRemoved
    }

    func streamEvents(deviceId: String, onReady: () -> Void) async throws -> StreamOutcome {
        let req = try client.eventsRequest(currentDeviceId: deviceId)
        let (resp, lines) = try await client.apiClient.transport.lines(req)
        guard resp.isSuccess else {
            throw MikanHubError.fromResponse(status: resp.status, body: resp.body)
        }
        var parser = SSEParser()
        for try await line in lines {
            guard let event = parser.feed(line) else { continue }
            switch event {
            case .ready:
                onReady()
                onUpdate(.state(.connected))
            case let .deviceRemoved(removedId):
                if removedId == nil || removedId == deviceId {
                    return .deviceRemoved
                }
            default:
                await process(event)
            }
        }
        return .ended
    }

    /// 单个 SSE 事件的处理（单测直接调用）。
    public func process(_ event: DropEvent) async {
        switch event {
        case let .drop(item):
            await handleIncoming(item, notify: true)
        case let .delete(id):
            onUpdate(.deleted(id))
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
            onUpdate(.directory(dir))
        } catch let e as MikanHubError {
            // 目录失败只告警，保留旧目录与上次目标（不会把家人误判为已移除）
            onUpdate(.directoryFailed(e.errorDescription ?? "设备列表加载失败"))
            if e.isUnauthorized { onUpdate(.unauthorized) }
        } catch {
            onUpdate(.directoryFailed("设备列表加载失败：\(error.localizedDescription)"))
        }
    }

    /// 离线补收：首次运行只建立基线（列出但不弹通知，避免安装后一次性弹出历史传书），之后只通知新条目。
    public func catchUp(limit: Int = 50) async throws {
        let cfg = configStore.load()
        let items = try await client.fetchIncoming(currentDeviceId: cfg.deviceId, limit: limit)
        onUpdate(.inbox(items))
        let isBaseline = !isBaselineDone()
        // 旧条目先处理，通知顺序与时间顺序一致
        for item in items.sorted(by: { $0.createdAt < $1.createdAt }) {
            if isBaseline {
                ledger.remember(item.id)
            } else {
                await handleIncoming(item, notify: true)
            }
        }
        if isBaseline {
            markBaselineDone()
        }
        persist()
    }

    func handleIncoming(_ item: DropItem, notify: Bool) async {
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
                onUpdate(.incoming(IncomingDelivery(item: item, localFileURL: local, downloadError: nil)))
            } catch {
                let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                onUpdate(.incoming(IncomingDelivery(item: item, localFileURL: nil, downloadError: msg)))
            }
        } else {
            onUpdate(.incoming(IncomingDelivery(item: item, localFileURL: nil, downloadError: nil)))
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
