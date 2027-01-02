import Foundation

/// 防重复通知记录：有上限、带 TTL 的「已处理条目」集合（默认 48 小时 / 1000 条，覆盖服务端最长 168 小时外的常规 24 小时过期）。
/// 支持快照持久化，App 重启后的离线补收不会把已经通知过的条目再弹一次。
public final class NotifiedLedger: @unchecked Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public let id: String
        public let expiresAt: Date
    }

    private let lock = NSLock()
    private var order: [Entry] = []
    private var index: [String: Date] = [:]
    public let ttl: TimeInterval
    public let maxEntries: Int
    private let clock: @Sendable () -> Date

    public init(ttl: TimeInterval = 48 * 3600, maxEntries: Int = 1000, clock: @escaping @Sendable () -> Date = { Date() }) {
        precondition(ttl > 0 && maxEntries > 0)
        self.ttl = ttl
        self.maxEntries = maxEntries
        self.clock = clock
    }

    public var count: Int {
        lock.lock(); defer { lock.unlock() }
        pruneLocked(clock())
        return index.count
    }

    /// 第一次见到返回 true（应通知）；已记录过返回 false（重复 / 回声）。
    public func markIfNew(_ id: String) -> Bool {
        guard !id.isEmpty else { return false }
        lock.lock(); defer { lock.unlock() }
        let now = clock()
        pruneLocked(now)
        if index[id] != nil { return false }
        addLocked(id, now.addingTimeInterval(ttl))
        return true
    }

    public func remember(_ id: String) {
        guard !id.isEmpty else { return }
        lock.lock(); defer { lock.unlock() }
        let now = clock()
        pruneLocked(now)
        if index[id] != nil {
            order.removeAll { $0.id == id }
        }
        addLocked(id, now.addingTimeInterval(ttl))
    }

    /// 撤销记录（例如下载因登录失效中断，重新登录后需要再次处理）。
    public func forget(_ id: String) {
        lock.lock(); defer { lock.unlock() }
        guard index.removeValue(forKey: id) != nil else { return }
        order.removeAll { $0.id == id }
    }

    public func contains(_ id: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        pruneLocked(clock())
        return index[id] != nil
    }

    public func snapshot() -> [Entry] {
        lock.lock(); defer { lock.unlock() }
        pruneLocked(clock())
        return order
    }

    public func restore(_ entries: [Entry]) {
        lock.lock(); defer { lock.unlock() }
        let now = clock()
        for e in entries where e.expiresAt > now && index[e.id] == nil {
            addLocked(e.id, min(e.expiresAt, now.addingTimeInterval(ttl)))
        }
    }

    private func addLocked(_ id: String, _ expires: Date) {
        index[id] = expires
        order.append(Entry(id: id, expiresAt: expires))
        while order.count > maxEntries {
            let dropped = order.removeFirst()
            index.removeValue(forKey: dropped.id)
        }
    }

    private func pruneLocked(_ now: Date) {
        guard order.contains(where: { $0.expiresAt <= now }) else { return }
        order.removeAll { $0.expiresAt <= now }
        index = Dictionary(uniqueKeysWithValues: order.map { ($0.id, $0.expiresAt) })
    }
}

/// 是否应作为「收到新传书」处理（与 Windows `DropCoordinator` 过滤一致）：
/// 自己发出的回声、单纯发件、定向发给本人其他设备的条目一律不通知。
public enum IncomingFilter {
    public static func shouldNotify(_ item: DropItem, currentDeviceId: String) -> Bool {
        let fromSelfDevice = (item.from.deviceId ?? "") == currentDeviceId && !currentDeviceId.isEmpty
        if fromSelfDevice && !item.toThisDevice { return false }
        if item.outgoing && !item.incoming { return false }
        guard item.incoming else { return false }
        if let target = item.to.deviceId, !target.isEmpty, target != currentDeviceId { return false }
        return true
    }
}

/// SSE 增量解析器（W3C EventSource 规则子集）：`event:` / `data:`（多行拼接）/ 空行分发 / `:` 注释视为心跳 / `retry:`。
public struct SSEParser: Sendable {
    private var eventName = ""
    private var dataLines: [String] = []
    public private(set) var retryMillis: Int?

    public init() {}

    /// 输入一行（不含换行符），返回分发出的事件（如有）。
    public mutating func feed(_ line: String) -> DropEvent? {
        if line.isEmpty {
            defer { reset() }
            guard !dataLines.isEmpty || !eventName.isEmpty else { return nil }
            let name = eventName.isEmpty ? "message" : eventName
            return DropParser.event(name: name, data: dataLines.joined(separator: "\n"))
        }
        if line.hasPrefix(":") {
            return .heartbeat
        }
        let field: Substring
        var value: Substring
        if let colon = line.firstIndex(of: ":") {
            field = line[line.startIndex..<colon]
            value = line[line.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = Substring(line)
            value = ""
        }
        switch field {
        case "event":
            eventName = String(value)
        case "data":
            dataLines.append(String(value))
        case "retry":
            if let n = Int(value), n >= 0 { retryMillis = n }
        default:
            break
        }
        return nil
    }

    private mutating func reset() {
        eventName = ""
        dataLines.removeAll()
    }
}

/// 断线重连退避：1s, 2s, 4s … 封顶 60s。只有补收成功、且随后正常结束或断开前已稳定连接
/// `stableConnectionInterval` 秒的订阅才重置（见 `shouldReset`；稳定时长从补收成功算到断开，不含断开后的复核耗时）。
public struct ReconnectBackoff: Sendable {
    public private(set) var attempt = 0
    public let base: TimeInterval
    public let cap: TimeInterval

    public init(base: TimeInterval = 1, cap: TimeInterval = 60) {
        self.base = base
        self.cap = cap
    }

    public mutating func nextDelay() -> TimeInterval {
        let d = min(cap, base * pow(2, Double(min(attempt, 16))))
        attempt += 1
        return d
    }

    public mutating func reset() {
        attempt = 0
    }

    /// 连接稳定这么久之后，即使随后出错断开也把退避清零。
    public static let stableConnectionInterval: TimeInterval = 30

    /// 只对「补收已成功」的订阅调用：正常结束，或出错前已稳定连接足够久，才清零退避。
    /// 补收失败、连上后很快 401 / 出错的循环一律不清零，退避持续增长，不会原地空转。
    public static func shouldReset(endedWithError: Bool, connectedFor: TimeInterval, stableAfter: TimeInterval = stableConnectionInterval) -> Bool {
        !endedWithError || connectedFor >= stableAfter
    }
}
