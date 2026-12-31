import Foundation

/// 非敏感配置存储抽象：生产用 JSON 文件（原子写），单测用内存实现。
public protocol ConfigStore: AnyObject, Sendable {
    func load() -> AppConfig
    func save(_ config: AppConfig) throws
}

public extension ConfigStore {
    /// 读取 → 修改 → 写回，返回修改后的配置。
    @discardableResult
    func update(_ mutate: (inout AppConfig) -> Void) throws -> AppConfig {
        var cfg = load()
        mutate(&cfg)
        try save(cfg)
        return cfg
    }
}

public final class InMemoryConfigStore: ConfigStore, @unchecked Sendable {
    private let lock = NSLock()
    private var current: AppConfig
    public private(set) var saveCount = 0

    public init(_ initial: AppConfig = AppConfig()) {
        current = initial
    }

    public func load() -> AppConfig {
        lock.lock(); defer { lock.unlock() }
        return current
    }

    public func save(_ config: AppConfig) throws {
        lock.lock(); defer { lock.unlock() }
        current = config
        saveCount += 1
    }
}

/// `~/Library/Application Support/MikanHub/config.json`，目录 0700、文件 0600，写入走临时文件 + 原子替换。
public final class JSONFileConfigStore: ConfigStore, @unchecked Sendable {
    public let fileURL: URL
    private let lock = NSLock()

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    public static func defaultFileURL(fileManager: FileManager = .default) -> URL {
        let base = (try? fileManager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? fileManager.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
        return base.appendingPathComponent("MikanHub", isDirectory: true).appendingPathComponent("config.json")
    }

    public func load() -> AppConfig {
        lock.lock(); defer { lock.unlock() }
        guard let data = try? Data(contentsOf: fileURL), !data.isEmpty else { return AppConfig() }
        return (try? JSONDecoder().decode(AppConfig.self, from: data)) ?? AppConfig()
    }

    public func save(_ config: AppConfig) throws {
        lock.lock(); defer { lock.unlock() }
        let dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(config)
        try data.write(to: fileURL, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
    }
}
