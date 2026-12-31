import Foundation

public struct TargetResolution: Equatable, Sendable {
    public let target: DropTarget?
    public let previousTargetMissing: Bool
    public let warning: String?

    public init(target: DropTarget?, previousTargetMissing: Bool, warning: String?) {
        self.target = target
        self.previousTargetMissing = previousTargetMissing
        self.warning = warning
    }
}

/// 与 Windows `TargetSelectionGuard` 同一套护栏：用复合身份（归属 + userId + deviceId）解析「上次发送」，
/// 设备消失、换了主人或信息不全时明确告警并要求重新选择，绝不静默改发给其他设备或其他人。
public enum TargetSelectionGuard {
    public static func resolve(_ remembered: SavedDropTarget?, in directory: DropDirectory) -> TargetResolution {
        guard let r = remembered else {
            return TargetResolution(target: nil, previousTargetMissing: false, warning: nil)
        }
        let meId = directory.me?.id

        switch r.kind {
        case .device:
            guard let deviceId = r.deviceId, !deviceId.isEmpty else {
                return TargetResolution(target: nil, previousTargetMissing: false, warning: nil)
            }
            if r.isOwnDevice == true {
                if let d = directory.myDevices.first(where: { !$0.isThis && $0.id == deviceId && sameUser(r.userId, $0.userId ?? meId) }) {
                    return TargetResolution(target: .ownDevice(d, ownerUserId: meId), previousTargetMissing: false, warning: nil)
                }
                return missingDevice(r.displayName)
            }
            if r.isOwnDevice == false {
                if let uid = r.userId, !uid.isEmpty,
                   let d = directory.familyDevices.first(where: { $0.id == deviceId && $0.userId == uid }) {
                    return TargetResolution(target: .familyDevice(d), previousTargetMissing: false, warning: nil)
                }
                return missingDevice(r.displayName)
            }
            // 旧配置未记录归属：必须 userId 严格匹配才认，否则 fail closed
            if let uid = r.userId, !uid.isEmpty {
                if let d = directory.myDevices.first(where: { !$0.isThis && $0.id == deviceId && ($0.userId ?? meId) == uid }) {
                    return TargetResolution(target: .ownDevice(d, ownerUserId: meId), previousTargetMissing: false, warning: nil)
                }
                if let d = directory.familyDevices.first(where: { $0.id == deviceId && $0.userId == uid }) {
                    return TargetResolution(target: .familyDevice(d), previousTargetMissing: false, warning: nil)
                }
            }
            return missingDevice(r.displayName)
        case .familyMember:
            guard let uid = r.userId, !uid.isEmpty else {
                return TargetResolution(target: nil, previousTargetMissing: false, warning: nil)
            }
            if let m = directory.familyMembers.first(where: { $0.userId == uid }) {
                return TargetResolution(target: .member(m), previousTargetMissing: false, warning: nil)
            }
            return TargetResolution(
                target: nil,
                previousTargetMissing: true,
                warning: "上次选择的家人「\(r.displayName)」已不在可用列表中，请重新选择发送目标。"
            )
        }
    }

    public static func isStillAvailable(_ target: DropTarget?, in directory: DropDirectory) -> Bool {
        guard let t = target else { return false }
        return resolve(t.toSaved(), in: directory).target != nil
    }

    private static func sameUser(_ remembered: String?, _ actual: String?) -> Bool {
        guard let a = remembered, !a.isEmpty, let b = actual, !b.isEmpty else { return false }
        return a == b
    }

    private static func missingDevice(_ name: String) -> TargetResolution {
        TargetResolution(
            target: nil,
            previousTargetMissing: true,
            warning: "上次选择的设备「\(name)」已消失或被移除，请重新选择目标（不会自动改发给其他设备）。"
        )
    }
}

public enum TargetSectionKind: String, Sendable {
    case recent
    case myDevices
    case familyDevices
    case familyMembers

    public var title: String {
        switch self {
        case .recent: return "上次发送"
        case .myDevices: return "我的设备"
        case .familyDevices: return "家人设备"
        case .familyMembers: return "家人（不限设备）"
        }
    }
}

public struct TargetOption: Equatable, Sendable, Identifiable {
    public let target: DropTarget
    public let subtitle: String
    public let online: Bool
    public let isRecent: Bool

    public init(target: DropTarget, subtitle: String, online: Bool, isRecent: Bool) {
        self.target = target
        self.subtitle = subtitle
        self.online = online
        self.isRecent = isRecent
    }

    public var id: String { target.id }
}

public struct TargetSection: Equatable, Sendable, Identifiable {
    public let kind: TargetSectionKind
    public let options: [TargetOption]

    public init(kind: TargetSectionKind, options: [TargetOption]) {
        self.kind = kind
        self.options = options
    }

    public var id: String { kind.rawValue }
    public var title: String { kind.title }
}

/// 把目录排成「上次发送 / 我的设备 / 家人设备 / 家人」四组；本机永远不出现在可选目标里。
/// 组内顺序：在线优先，其次最近活跃，再按名称；「上次发送」只在经护栏确认仍可用时出现。
public enum TargetGrouping {
    public static func sections(directory: DropDirectory, remembered: SavedDropTarget?) -> (sections: [TargetSection], resolution: TargetResolution) {
        let resolution = TargetSelectionGuard.resolve(remembered, in: directory)
        let recent = resolution.target
        let meId = directory.me?.id
        var out: [TargetSection] = []

        let mine = directory.myDevices
            .filter { !$0.isThis && $0.id != directory.currentDeviceId && !$0.id.isEmpty }
            .sorted(by: deviceOrder)
            .map { d -> TargetOption in
                let t = DropTarget.ownDevice(d, ownerUserId: meId)
                return TargetOption(target: t, subtitle: d.online ? "在线 · 我的设备" : "离线 · 上线后仍可接收", online: d.online, isRecent: t.matches(recent))
            }
        let family = directory.familyDevices
            .filter { !$0.id.isEmpty && ($0.userId ?? "").isEmpty == false }
            .sorted(by: deviceOrder)
            .map { d -> TargetOption in
                let t = DropTarget.familyDevice(d)
                return TargetOption(target: t, subtitle: d.online ? "在线 · \(d.userName ?? "家人")的设备" : "离线 · 上线后仍可接收", online: d.online, isRecent: t.matches(recent))
            }
        let members = directory.familyMembers
            .filter { !$0.userId.isEmpty && $0.userId != meId }
            .sorted { a, b in
                if a.hasOnlineDevice != b.hasOnlineDevice { return a.hasOnlineDevice }
                return a.name.localizedStandardCompare(b.name) == .orderedAscending
            }
            .map { m -> TargetOption in
                let t = DropTarget.member(m)
                let sub = m.devicesCount > 0 ? "发到 TA 的任意设备（\(m.devicesCount) 台）" : "暂无设备，登录后即可收到"
                return TargetOption(target: t, subtitle: sub, online: m.hasOnlineDevice, isRecent: t.matches(recent))
            }

        if let r = recent {
            let source = (mine + family + members).first { $0.target.matches(r) }
            let sub = source?.subtitle ?? "上次发送目标"
            out.append(TargetSection(kind: .recent, options: [TargetOption(target: r, subtitle: sub, online: source?.online ?? false, isRecent: true)]))
        }
        if !mine.isEmpty { out.append(TargetSection(kind: .myDevices, options: mine)) }
        if !family.isEmpty { out.append(TargetSection(kind: .familyDevices, options: family)) }
        if !members.isEmpty { out.append(TargetSection(kind: .familyMembers, options: members)) }
        return (out, resolution)
    }

    static func deviceOrder(_ a: DropDevice, _ b: DropDevice) -> Bool {
        if a.online != b.online { return a.online }
        if a.lastSeenAt != b.lastSeenAt { return a.lastSeenAt > b.lastSeenAt }
        return a.name.localizedStandardCompare(b.name) == .orderedAscending
    }
}

/// 拖放 / Finder 右键 / 剪贴板发送前的决策：只有「上次发送」经护栏确认仍可用时才直接发送，否则弹出选择器并带上告警。
public enum SendPlan: Equatable, Sendable {
    case sendNow(DropTarget)
    case chooseTarget(warning: String?)
}

public enum SendPlanner {
    public static func plan(remembered: SavedDropTarget?, directory: DropDirectory?, directoryFresh: Bool) -> SendPlan {
        guard let dir = directory, directoryFresh else {
            // 目录加载失败或已过期：不凭旧缓存盲发
            return .chooseTarget(warning: remembered == nil ? nil : "设备列表尚未刷新成功，请确认发送目标后再发送。")
        }
        let r = TargetSelectionGuard.resolve(remembered, in: dir)
        if let t = r.target { return .sendNow(t) }
        return .chooseTarget(warning: r.warning)
    }
}
