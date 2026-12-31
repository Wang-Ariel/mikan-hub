import Foundation

/// 发送目标种类：某台具体设备，或某位家人（不限设备，服务端按 toUserId 投递到其名下任意设备）。
public enum DropTargetKind: String, Codable, Sendable {
    case device
    case familyMember
}

/// 记住的「上次发送」目标。复合身份（userId + deviceId + 是否本人设备），绝不只凭 deviceId 判断。
public struct SavedDropTarget: Codable, Equatable, Sendable {
    public var kind: DropTargetKind
    public var deviceId: String?
    public var userId: String?
    public var displayName: String
    public var isOwnDevice: Bool?

    public init(kind: DropTargetKind, deviceId: String?, userId: String?, displayName: String, isOwnDevice: Bool?) {
        self.kind = kind
        self.deviceId = deviceId
        self.userId = userId
        self.displayName = displayName
        self.isOwnDevice = isOwnDevice
    }
}

/// 非敏感配置（JSON 落盘在 ~/Library/Application Support/MikanHub/config.json）。
/// 登录会话 Cookie 绝不写入这里，只进 Keychain（见 SessionVault）。
public struct AppConfig: Codable, Equatable, Sendable {
    public static let deviceIdPattern = "^[A-Za-z0-9_-]{16,64}$"

    public var serverUrl: String
    public var deviceId: String
    public var deviceName: String
    public var downloadDirectory: String
    public var lastTarget: SavedDropTarget?
    public var autoDownloadFiles: Bool
    public var hotkeyEnabled: Bool
    /// 本机已被服务端移除（或长期未用被清理）：持久化停用，重启后也绝不自动重新登记，须用户重新授权登录恢复。
    public var deviceDisabled: Bool
    /// `lastTarget` 属于哪个账号（`服务器|用户 ID`）；换账号后旧的「上次发送」作废。
    public var lastTargetAccount: String?

    public init(
        serverUrl: String = "",
        deviceId: String = "",
        deviceName: String = "",
        downloadDirectory: String = "",
        lastTarget: SavedDropTarget? = nil,
        autoDownloadFiles: Bool = true,
        hotkeyEnabled: Bool = true,
        deviceDisabled: Bool = false,
        lastTargetAccount: String? = nil
    ) {
        self.serverUrl = serverUrl
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.downloadDirectory = downloadDirectory
        self.lastTarget = lastTarget
        self.autoDownloadFiles = autoDownloadFiles
        self.hotkeyEnabled = hotkeyEnabled
        self.deviceDisabled = deviceDisabled
        self.lastTargetAccount = lastTargetAccount
    }

    private enum CodingKeys: String, CodingKey {
        case serverUrl, deviceId, deviceName, downloadDirectory, lastTarget, autoDownloadFiles, hotkeyEnabled, deviceDisabled, lastTargetAccount
    }

    // 向前兼容：缺字段一律取默认值，旧版配置不会因新增字段解码失败
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        serverUrl = try c.decodeIfPresent(String.self, forKey: .serverUrl) ?? ""
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId) ?? ""
        deviceName = try c.decodeIfPresent(String.self, forKey: .deviceName) ?? ""
        downloadDirectory = try c.decodeIfPresent(String.self, forKey: .downloadDirectory) ?? ""
        lastTarget = try c.decodeIfPresent(SavedDropTarget.self, forKey: .lastTarget)
        autoDownloadFiles = try c.decodeIfPresent(Bool.self, forKey: .autoDownloadFiles) ?? true
        hotkeyEnabled = try c.decodeIfPresent(Bool.self, forKey: .hotkeyEnabled) ?? true
        deviceDisabled = try c.decodeIfPresent(Bool.self, forKey: .deviceDisabled) ?? false
        lastTargetAccount = try c.decodeIfPresent(String.self, forKey: .lastTargetAccount)
    }

    /// 账号身份键：服务器地址 + 用户 ID。
    public static func accountKey(serverUrl: String, userId: String?) -> String {
        "\(serverUrl)|\(userId ?? "")"
    }

    /// 只有属于当前账号的「上次发送」才参与预选 / 拖放直发。
    public func rememberedTarget(forAccount account: String) -> SavedDropTarget? {
        guard let t = lastTarget, lastTargetAccount == account else { return nil }
        return t
    }

    /// 32 位小写十六进制随机设备标识（满足服务端 `^[A-Za-z0-9_-]{16,64}$`）。
    public static func generateDeviceId() -> String {
        SecureRandom.bytes(16).map { String(format: "%02x", $0) }.joined()
    }

    public static func isValidDeviceId(_ value: String) -> Bool {
        value.range(of: deviceIdPattern, options: .regularExpression) != nil
    }

    public static func defaultDownloadDirectory(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> String {
        home.appendingPathComponent("Downloads", isDirectory: true)
            .appendingPathComponent("MikanHub", isDirectory: true)
            .path
    }

    public static func defaultDeviceName(hostName: String? = Host.current().localizedName) -> String {
        let trimmed = (hostName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Mac" : String(trimmed.prefix(40))
    }

    /// 规范化服务器地址：缺省补 https://，只允许 http(s)，去掉 path 尾部斜杠、query 与 fragment。
    public static func normalizeServerUrl(_ raw: String) throws -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw MikanHubError.invalidConfiguration("请输入 Mikan Hub 服务器地址") }
        if !trimmed.contains("://") {
            trimmed = "https://" + trimmed
        }
        guard var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = comps.host, !host.isEmpty
        else {
            throw MikanHubError.invalidConfiguration("服务器地址格式无效，请输入有效的 http(s) 地址")
        }
        if comps.user != nil || comps.password != nil {
            throw MikanHubError.invalidConfiguration("服务器地址不能包含用户名或密码")
        }
        comps.scheme = scheme
        comps.host = host.lowercased()
        comps.query = nil
        comps.fragment = nil
        while comps.path.hasSuffix("/") {
            comps.path.removeLast()
        }
        guard let out = comps.string else {
            throw MikanHubError.invalidConfiguration("服务器地址格式无效，请输入有效的 http(s) 地址")
        }
        return out
    }

    /// 补齐默认值；返回是否发生了修改（需要回写）。
    @discardableResult
    public mutating func ensureDefaults(hostName: String? = nil, home: URL? = nil) -> Bool {
        var changed = false
        if !AppConfig.isValidDeviceId(deviceId) {
            deviceId = AppConfig.generateDeviceId()
            changed = true
        }
        if deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            deviceName = hostName.map { AppConfig.defaultDeviceName(hostName: $0) } ?? AppConfig.defaultDeviceName()
            changed = true
        }
        if downloadDirectory.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            downloadDirectory = home.map { AppConfig.defaultDownloadDirectory(home: $0) } ?? AppConfig.defaultDownloadDirectory()
            changed = true
        }
        return changed
    }

    public var serverBaseURL: URL? {
        guard !serverUrl.isEmpty else { return nil }
        return URL(string: serverUrl)
    }
}
