import Foundation
#if canImport(Security)
import Security
#endif

/// 敏感数据存储抽象：生产走 macOS Keychain（SecItemAdd / CopyMatching / Update / Delete），单测用内存实现。
public protocol SecureDataStore: AnyObject, Sendable {
    func read() throws -> Data?
    func write(_ data: Data) throws
    func delete() throws
}

public final class InMemorySecureDataStore: SecureDataStore, @unchecked Sendable {
    private let lock = NSLock()
    private var data: Data?
    public private(set) var writeCount = 0
    public private(set) var deleteCount = 0
    /// 便于单测模拟 Keychain 故障。
    public var failNextWrite: MikanHubError?
    public var failNextDelete: MikanHubError?

    public init(initial: Data? = nil) {
        data = initial
    }

    public func read() throws -> Data? {
        lock.lock(); defer { lock.unlock() }
        return data
    }

    public func write(_ newData: Data) throws {
        lock.lock(); defer { lock.unlock() }
        if let err = failNextWrite {
            failNextWrite = nil
            throw err
        }
        data = newData
        writeCount += 1
    }

    public func delete() throws {
        lock.lock(); defer { lock.unlock() }
        if let err = failNextDelete {
            failNextDelete = nil
            throw err
        }
        data = nil
        deleteCount += 1
    }
}

#if canImport(Security)
/// 通用密码（kSecClassGenericPassword）条目，仅本机、首次解锁后可读，不随 iCloud 钥匙串同步。
///
/// 保护级别（如实说明）：这是 macOS 传统的「登录钥匙串」条目，加密依赖用户登录钥匙串并受条目 ACL 约束；
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` 在传统钥匙串上不是强制的访问控制，主要用于阻止
/// 迁移 / 同步到其他设备。未使用需要开发者签名与 entitlement 的「数据保护钥匙串」（ad-hoc 签名无法使用），
/// 因此重新构建或更新 App（签名身份变化）后，系统可能弹窗请求允许 MikanHub 读取已保存的会话。
public final class KeychainStore: SecureDataStore, @unchecked Sendable {
    public let service: String
    public let account: String

    public init(service: String, account: String = "session") {
        self.service = service
        self.account = account
    }

    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    public func read() throws -> Data? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            return result as? Data
        case errSecItemNotFound:
            return nil
        default:
            throw KeychainStore.error(status, action: "读取钥匙串失败")
        }
    }

    public func write(_ data: Data) throws {
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attrs as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw KeychainStore.error(updateStatus, action: "更新钥匙串失败")
        }
        var add = baseQuery
        for (k, v) in attrs { add[k] = v }
        add[kSecAttrLabel as String] = "Mikan Hub 登录会话"
        let addStatus = SecItemAdd(add as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw KeychainStore.error(addStatus, action: "写入钥匙串失败")
        }
    }

    public func delete() throws {
        let status = SecItemDelete(baseQuery as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainStore.error(status, action: "删除钥匙串条目失败")
        }
    }

    /// 「当前环境根本无法访问钥匙串」的状态码（无图形会话 / 钥匙串被锁且不能交互 / 缺少 entitlement / 无默认钥匙串），
    /// 与真正的读写失败区分开：单测只在这些情况下跳过，其余错误一律视为失败。
    public static let unavailableStatuses: Set<OSStatus> = [
        errSecInteractionNotAllowed, errSecMissingEntitlement, errSecNotAvailable, errSecNoSuchKeychain, errSecNoDefaultKeychain,
    ]

    static func error(_ status: OSStatus, action: String) -> MikanHubError {
        if unavailableStatuses.contains(status) {
            return .keychainUnavailable(status: status, message: "\(action)：当前环境无法访问钥匙串（\(describe(status))）")
        }
        return .keychain("\(action)（\(describe(status))）")
    }

    static func describe(_ status: OSStatus) -> String {
        if let msg = SecCopyErrorMessageString(status, nil) as String? {
            return "\(status) \(msg)"
        }
        return "\(status)"
    }
}
#endif
