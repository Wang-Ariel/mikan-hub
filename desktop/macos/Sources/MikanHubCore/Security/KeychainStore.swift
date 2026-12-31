import Foundation
#if canImport(Security)
import Security
#endif

/// 敏感数据存储抽象：生产走 macOS Keychain（SecItemAdd / CopyMatching / Update / Delete），单测用内存实现。
public protocol SecureDataStore: AnyObject {
    func read() throws -> Data?
    func write(_ data: Data) throws
    func delete() throws
}

public final class InMemorySecureDataStore: SecureDataStore {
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
public final class KeychainStore: SecureDataStore {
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
            throw MikanHubError.keychain("读取钥匙串失败（\(KeychainStore.describe(status))）")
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
            throw MikanHubError.keychain("更新钥匙串失败（\(KeychainStore.describe(updateStatus))）")
        }
        var add = baseQuery
        for (k, v) in attrs { add[k] = v }
        add[kSecAttrLabel as String] = "Mikan Hub 登录会话"
        let addStatus = SecItemAdd(add as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw MikanHubError.keychain("写入钥匙串失败（\(KeychainStore.describe(addStatus))）")
        }
    }

    public func delete() throws {
        let status = SecItemDelete(baseQuery as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw MikanHubError.keychain("删除钥匙串条目失败（\(KeychainStore.describe(status))）")
        }
    }

    static func describe(_ status: OSStatus) -> String {
        if let msg = SecCopyErrorMessageString(status, nil) as String? {
            return "\(status) \(msg)"
        }
        return "\(status)"
    }
}
#endif
