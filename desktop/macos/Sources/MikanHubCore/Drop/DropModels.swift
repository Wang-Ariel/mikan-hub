import Foundation

public struct DropUser: Equatable, Sendable {
    public let id: String
    public let displayName: String

    public init(id: String, displayName: String) {
        self.id = id
        self.displayName = displayName
    }
}

/// `deviceToApi`：`{ id, name, platform, online, lastSeenAt, isThis }`，家人设备另带 `{ userId, userName }`。
public struct DropDevice: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let platform: String
    public let online: Bool
    public let lastSeenAt: Int64
    public let isThis: Bool
    public let userId: String?
    public let userName: String?

    public init(id: String, name: String, platform: String = "other", online: Bool = false, lastSeenAt: Int64 = 0, isThis: Bool = false, userId: String? = nil, userName: String? = nil) {
        self.id = id
        self.name = name
        self.platform = platform
        self.online = online
        self.lastSeenAt = lastSeenAt
        self.isThis = isThis
        self.userId = userId
        self.userName = userName
    }
}

/// `familyMembers`：`{ userId, name, devicesCount }`（无设备的家人也会列出，可直接按人发送）。
public struct FamilyMember: Equatable, Sendable, Identifiable {
    public let userId: String
    public let name: String
    public let devicesCount: Int
    public let hasOnlineDevice: Bool

    public var id: String { userId }

    public init(userId: String, name: String, devicesCount: Int = 0, hasOnlineDevice: Bool = false) {
        self.userId = userId
        self.name = name
        self.devicesCount = devicesCount
        self.hasOnlineDevice = hasOnlineDevice
    }
}

/// `GET /api/drop/devices?device=<本机>` 的完整目录。
public struct DropDirectory: Equatable, Sendable {
    public let me: DropUser?
    public let currentDeviceId: String?
    public let myDevices: [DropDevice]
    public let familyDevices: [DropDevice]
    public let familyMembers: [FamilyMember]

    public init(me: DropUser?, currentDeviceId: String?, myDevices: [DropDevice], familyDevices: [DropDevice], familyMembers: [FamilyMember]) {
        self.me = me
        self.currentDeviceId = currentDeviceId
        self.myDevices = myDevices
        self.familyDevices = familyDevices
        self.familyMembers = familyMembers
    }

    public static let empty = DropDirectory(me: nil, currentDeviceId: nil, myDevices: [], familyDevices: [], familyMembers: [])
}

/// 发送目标（与 Windows `DropTarget` 语义一致）：设备目标发 `toDeviceId`（+ `toUserId` 消歧），家人目标只发 `toUserId`。
public struct DropTarget: Equatable, Sendable, Identifiable {
    public let kind: DropTargetKind
    public let deviceId: String?
    public let userId: String?
    public let displayName: String
    public let isOwnDevice: Bool

    public var id: String {
        switch kind {
        case .device: return "device:\(isOwnDevice ? "own" : "family"):\(userId ?? "-"):\(deviceId ?? "-")"
        case .familyMember: return "member:\(userId ?? "-")"
        }
    }

    public init(kind: DropTargetKind, deviceId: String?, userId: String?, displayName: String, isOwnDevice: Bool) {
        self.kind = kind
        self.deviceId = deviceId
        self.userId = userId
        self.displayName = displayName
        self.isOwnDevice = isOwnDevice
    }

    public static func ownDevice(_ d: DropDevice, ownerUserId: String?) -> DropTarget {
        let uid = (d.userId?.isEmpty == false) ? d.userId : ownerUserId
        return DropTarget(kind: .device, deviceId: d.id, userId: uid, displayName: d.name, isOwnDevice: true)
    }

    public static func familyDevice(_ d: DropDevice) -> DropTarget {
        let label = (d.userName?.isEmpty == false) ? "\(d.userName!) · \(d.name)" : d.name
        return DropTarget(kind: .device, deviceId: d.id, userId: d.userId, displayName: label, isOwnDevice: false)
    }

    public static func member(_ m: FamilyMember) -> DropTarget {
        DropTarget(kind: .familyMember, deviceId: nil, userId: m.userId, displayName: m.name, isOwnDevice: false)
    }

    /// 复合身份比对：设备目标要求 deviceId、userId、归属三者都一致；缺 userId 一律视为不匹配（fail closed）。
    public func matches(_ other: DropTarget?) -> Bool {
        guard let other = other, kind == other.kind else { return false }
        if kind == .familyMember {
            return userId != nil && userId == other.userId
        }
        guard isOwnDevice == other.isOwnDevice, deviceId == other.deviceId else { return false }
        guard let a = userId, !a.isEmpty, let b = other.userId, !b.isEmpty else { return false }
        return a == b
    }

    public func toSaved() -> SavedDropTarget {
        SavedDropTarget(kind: kind, deviceId: deviceId, userId: userId, displayName: displayName, isOwnDevice: isOwnDevice)
    }
}

public struct DropParty: Equatable, Sendable {
    public let userId: String?
    public let userName: String?
    public let deviceId: String?
    public let deviceName: String?

    public init(userId: String?, userName: String?, deviceId: String?, deviceName: String?) {
        self.userId = userId
        self.userName = userName
        self.deviceId = deviceId
        self.deviceName = deviceName
    }
}

/// `toApi`：`{ id, kind: text|image|file, from{…}, to{…}, toAnyDevice, outgoing, incoming, toThisDevice, createdAt, expiresAt, text | filename+mimeType+size }`
public struct DropItem: Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let text: String?
    public let filename: String?
    public let mimeType: String?
    public let size: Int64
    public let from: DropParty
    public let to: DropParty
    public let toAnyDevice: Bool
    public let outgoing: Bool
    public let incoming: Bool
    public let toThisDevice: Bool
    public let createdAt: Int64
    public let expiresAt: Int64

    public init(id: String, kind: String, text: String? = nil, filename: String? = nil, mimeType: String? = nil, size: Int64 = 0,
                from: DropParty, to: DropParty, toAnyDevice: Bool = false, outgoing: Bool = false, incoming: Bool = true,
                toThisDevice: Bool = false, createdAt: Int64 = 0, expiresAt: Int64 = 0) {
        self.id = id
        self.kind = kind
        self.text = text
        self.filename = filename
        self.mimeType = mimeType
        self.size = size
        self.from = from
        self.to = to
        self.toAnyDevice = toAnyDevice
        self.outgoing = outgoing
        self.incoming = incoming
        self.toThisDevice = toThisDevice
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public var isText: Bool { kind.lowercased() == "text" }
    public var isImage: Bool { kind.lowercased() == "image" }
    public var isFile: Bool { !isText }

    public var createdDate: Date { Date(timeIntervalSince1970: Double(createdAt) / 1000.0) }

    /// 「爸爸 · iPhone」式来源标签。
    public var senderLabel: String {
        let user = from.userName?.isEmpty == false ? from.userName! : "家人"
        if let dev = from.deviceName, !dev.isEmpty { return "\(user) · \(dev)" }
        return user
    }
}

/// SSE 事件（`/api/drop/events?deviceId=…`）。
public enum DropEvent: Equatable, Sendable {
    case ready(userId: String?, deviceId: String?)
    case drop(DropItem)
    case delete(id: String)
    case devicesChanged
    case deviceRemoved(deviceId: String?)
    case heartbeat
    case unknown(name: String)
}
