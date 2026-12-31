import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// 打包好的临时压缩包。发送结束（成功或失败）后必须调用 `cleanup()`；`FolderArchiver.purgeStale` 兜底清理残留。
public struct PackedArchive: Equatable, Sendable {
    public let zipURL: URL
    public let fileCount: Int
    public let directoryCount: Int
    public let ignoredCount: Int
    public let totalBytes: Int64
    public let archiveBytes: Int64

    public init(zipURL: URL, fileCount: Int, directoryCount: Int, ignoredCount: Int, totalBytes: Int64, archiveBytes: Int64) {
        self.zipURL = zipURL
        self.fileCount = fileCount
        self.directoryCount = directoryCount
        self.ignoredCount = ignoredCount
        self.totalBytes = totalBytes
        self.archiveBytes = archiveBytes
    }

    public var filename: String { zipURL.lastPathComponent }

    public func cleanup() {
        try? FileManager.default.removeItem(at: zipURL.deletingLastPathComponent())
    }
}

public struct FolderArchiverLimits: Equatable, Sendable {
    public var maxTotalBytes: Int64
    public var maxArchiveBytes: Int64
    public var maxFileCount: Int
    public var maxDepth: Int

    public init(maxTotalBytes: Int64 = DropClient.maxFileBytes, maxArchiveBytes: Int64 = DropClient.maxFileBytes, maxFileCount: Int = 1000, maxDepth: Int = 32) {
        self.maxTotalBytes = maxTotalBytes
        self.maxArchiveBytes = maxArchiveBytes
        self.maxFileCount = maxFileCount
        self.maxDepth = maxDepth
    }
}

/// 安全文件夹打包器：把文件夹打成 `<文件夹名>.zip`（压缩包内顶层就是该文件夹）。
/// - 自动忽略 `.DS_Store`、`__MACOSX`、`._*`、`Thumbs.db`（计数后告知用户，不算「静默」）
/// - 硬拒：选中的文件夹本身是符号链接、内部符号链接（逃逸到外部单独提示）、不安全名称（ZIP Slip）、设备 / 管道 / 套接字、不可读文件或子目录
/// - 读取走 `SafeFileReader`：根目录 fd + 逐级 `openat(O_NOFOLLOW)` + `fstat` 核对 inode / 类型 / 大小 + 限量读取，
///   扫描后被篡改（换成符号链接、替换文件、追加内容）一律阻断
/// - 硬限：原始总大小与压缩包大小都 ≤ 50 MB、文件数与层级上限；任何失败都删除临时包
public enum FolderArchiver {
    public static let junkNames: Set<String> = [".ds_store", "__macosx", "thumbs.db"]
    public static let tempPrefix = "mikanhub-pack-"

    public static func isJunk(_ name: String) -> Bool {
        let lower = name.lowercased()
        return junkNames.contains(lower) || name.hasPrefix("._")
    }

    struct PlannedEntry {
        let url: URL
        let entryName: String
        /// 相对根目录的原始路径段（读取时逐级 openat，不经过任何路径字符串拼接）。
        let rawComponents: [String]
        let isDirectory: Bool
        let size: Int64
        let modified: Date
        let mode: UInt16
        let device: Int64
        let inode: UInt64
    }

    struct ScanResult {
        var entries: [PlannedEntry] = []
        var files = 0
        var directories = 0
        var ignored = 0
        var total: Int64 = 0
        var unreadable: [String] = []
    }

    public static func pack(folder: URL, limits: FolderArchiverLimits = FolderArchiverLimits(), tempRoot: URL = FileManager.default.temporaryDirectory) throws -> PackedArchive {
        let fm = FileManager.default
        // 不解析符号链接：选中的文件夹本身若是符号链接直接拒绝；目录内部的符号链接也一律不跟随
        let root = folder.standardizedFileURL
        let rootAttrs: [FileAttributeKey: Any]
        do {
            rootAttrs = try fm.attributesOfItem(atPath: root.path) // lstat 语义
        } catch {
            throw MikanHubError.packaging(.notADirectory(folder.lastPathComponent))
        }
        let rootType = rootAttrs[.type] as? FileAttributeType
        if rootType == .typeSymbolicLink {
            throw MikanHubError.packaging(.rootIsSymlink(folder.lastPathComponent))
        }
        guard rootType == .typeDirectory else {
            throw MikanHubError.packaging(.notADirectory(folder.lastPathComponent))
        }
        let rootName = FileNameSanitizer.sanitize(root.lastPathComponent, fallback: "folder")
        guard isSafeSegment(rootName) else { throw MikanHubError.packaging(.unsafeEntryName(root.lastPathComponent)) }
        // 先拿到根目录 fd（O_NOFOLLOW），之后所有读取都从这个 fd 出发
        let reader = try SafeFileReader(root: root, display: root.lastPathComponent)

        var scan = ScanResult()
        let rootReal = root.resolvingSymlinksInPath().path
        try walk(directory: root, rootReal: rootReal, relative: [rootName], rawRelative: [], depth: 0, limits: limits, scan: &scan)
        if !scan.unreadable.isEmpty {
            throw MikanHubError.packaging(.unreadable(scan.unreadable))
        }
        guard scan.files > 0 else { throw MikanHubError.packaging(.emptyFolder(root.lastPathComponent)) }

        let workDir = tempRoot.appendingPathComponent(tempPrefix + SecureRandom.hex(8), isDirectory: true)
        try fm.createDirectory(at: workDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let zipURL = workDir.appendingPathComponent(rootName + ".zip")
        var succeeded = false
        defer {
            if !succeeded { try? fm.removeItem(at: workDir) }
        }

        let writer = try ZipWriter(url: zipURL)
        do {
            try writer.addDirectory(rootName, modified: modificationDate(root))
            for entry in scan.entries {
                if entry.isDirectory {
                    try writer.addDirectory(entry.entryName, modified: entry.modified)
                    continue
                }
                let data = try reader.readFile(
                    components: entry.rawComponents,
                    expectedDevice: entry.device,
                    expectedInode: entry.inode,
                    expectedSize: entry.size,
                    display: relativeDisplay(entry.entryName)
                )
                try writer.addFile(entry.entryName, data: data, modified: entry.modified, mode: entry.mode)
                if Int64(writer.bytesWritten) > limits.maxArchiveBytes {
                    throw MikanHubError.packaging(.archiveTooLarge(limitBytes: limits.maxArchiveBytes, actualBytes: Int64(writer.bytesWritten)))
                }
            }
            try writer.finish()
        } catch {
            writer.abort()
            throw error
        }

        let archiveBytes = (try? fm.attributesOfItem(atPath: zipURL.path)[.size] as? NSNumber)?.int64Value ?? Int64(writer.bytesWritten)
        guard archiveBytes <= limits.maxArchiveBytes else {
            throw MikanHubError.packaging(.archiveTooLarge(limitBytes: limits.maxArchiveBytes, actualBytes: archiveBytes))
        }
        succeeded = true
        return PackedArchive(
            zipURL: zipURL,
            fileCount: scan.files,
            directoryCount: scan.directories,
            ignoredCount: scan.ignored,
            totalBytes: scan.total,
            archiveBytes: archiveBytes
        )
    }

    static func walk(directory: URL, rootReal: String, relative: [String], rawRelative: [String], depth: Int, limits: FolderArchiverLimits, scan: inout ScanResult) throws {
        guard depth <= limits.maxDepth else { throw MikanHubError.packaging(.tooDeep(limit: limits.maxDepth)) }
        let fm = FileManager.default
        let names: [String]
        do {
            names = try listDirectoryEntries(directory).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        } catch {
            scan.unreadable.append(relative.joined(separator: "/"))
            return
        }
        for rawName in names {
            if isJunk(rawName) {
                scan.ignored += 1
                continue
            }
            let child = directory.appendingPathComponent(rawName)
            let display = (relative + [rawName]).joined(separator: "/")
            let segment = rawName.precomposedStringWithCanonicalMapping
            guard isSafeSegment(segment) else { throw MikanHubError.packaging(.unsafeEntryName(display)) }
            let entryName = (relative + [segment]).joined(separator: "/")

            let attrs: [FileAttributeKey: Any]
            do {
                attrs = try fm.attributesOfItem(atPath: child.path) // 不跟随符号链接
            } catch {
                scan.unreadable.append(display)
                continue
            }
            let type = attrs[.type] as? FileAttributeType
            let perms = (attrs[.posixPermissions] as? NSNumber)?.uint16Value ?? 0o644
            let modified = (attrs[.modificationDate] as? Date) ?? Date()
            let device = (attrs[.systemNumber] as? NSNumber)?.int64Value ?? -1
            let inode = (attrs[.systemFileNumber] as? NSNumber)?.uint64Value ?? 0
            let rawPath = rawRelative + [rawName]

            if type == .typeSymbolicLink {
                if symlinkEscapes(child, rootReal: rootReal) {
                    throw MikanHubError.packaging(.symlinkEscape(display))
                }
                throw MikanHubError.packaging(.symlinkNotAllowed(display))
            } else if type == .typeDirectory {
                scan.directories += 1
                let before = scan.files
                let entriesBefore = scan.entries.count
                try walk(directory: child, rootReal: rootReal, relative: relative + [segment], rawRelative: rawPath, depth: depth + 1, limits: limits, scan: &scan)
                if scan.files == before {
                    // 空子目录也保留结构，避免收件方看到的目录树和原来不一致
                    scan.entries.insert(PlannedEntry(url: child, entryName: entryName + "/", rawComponents: rawPath, isDirectory: true, size: 0, modified: modified, mode: 0o40000 | (perms & 0o777), device: device, inode: inode), at: entriesBefore)
                }
            } else if type == .typeRegular {
                let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                guard isReadable(child) else {
                    scan.unreadable.append(display)
                    continue
                }
                scan.files += 1
                if scan.files > limits.maxFileCount {
                    throw MikanHubError.packaging(.tooManyFiles(limit: limits.maxFileCount))
                }
                scan.total += size
                if scan.total > limits.maxTotalBytes {
                    throw MikanHubError.packaging(.tooLarge(limitBytes: limits.maxTotalBytes, actualBytes: scan.total))
                }
                scan.entries.append(PlannedEntry(url: child, entryName: entryName, rawComponents: rawPath, isDirectory: false, size: size, modified: modified, mode: 0o100000 | (perms & 0o777), device: device, inode: inode))
            } else {
                throw MikanHubError.packaging(.unsupportedFileType(display))
            }
        }
    }

    /// 列出目录下磁盘上真实存在的全部条目名（仅去掉 `.` / `..`）。
    /// 刻意不用 `FileManager.contentsOfDirectory`：它在 Darwin 上走 CoreFoundation 的目录遍历（`_CFIterateDirectory`），
    /// 会仅凭名字静默跳过所有 `._*` 条目。那样走查根本看不到真实存在的 AppleDouble 文件 / 目录，
    /// 它们既不会被打包、也不会计入「已忽略」，告诉用户的过滤计数就与磁盘内容对不上。
    static func listDirectoryEntries(_ directory: URL) throws -> [String] {
        let handle = directory.withUnsafeFileSystemRepresentation { path in path.flatMap { opendir($0) } }
        guard let dir = handle else {
            throw MikanHubError.io("无法读取目录（\(String(cString: strerror(errno)))）")
        }
        defer { closedir(dir) }
        var names: [String] = []
        while true {
            errno = 0
            guard let entry = readdir(dir) else {
                let e = errno
                if e != 0 {
                    // 读到一半失败：整个目录按不可读处理，绝不拿半份列表继续打包
                    throw MikanHubError.io("读取目录失败（\(String(cString: strerror(e)))）")
                }
                return names
            }
            let rawName = entry.pointee.d_name
            let name: String = withUnsafeBytes(of: rawName) { raw in
                let cName = raw.baseAddress!.assumingMemoryBound(to: CChar.self)
                return FileManager.default.string(withFileSystemRepresentation: cName, length: strlen(cName))
            }
            if name.isEmpty || name == "." || name == ".." { continue }
            names.append(name)
        }
    }

    /// 单个路径段：非空、不是 `.` / `..`、不含 `/` `\` 与控制字符（反斜杠在 Windows 解压时会变成目录分隔符）。
    static func isSafeSegment(_ s: String) -> Bool {
        guard !s.isEmpty, s != ".", s != ".." else { return false }
        if s.contains("/") || s.contains("\\") { return false }
        return !s.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }

    static func symlinkEscapes(_ link: URL, rootReal: String) -> Bool {
        let resolved = link.resolvingSymlinksInPath().standardizedFileURL.path
        let rootPath = URL(fileURLWithPath: rootReal).resolvingSymlinksInPath().standardizedFileURL.path
        if resolved == rootPath { return false }
        return !resolved.hasPrefix(rootPath.hasSuffix("/") ? rootPath : rootPath + "/")
    }

    static func isReadable(_ url: URL) -> Bool {
        guard let h = try? FileHandle(forReadingFrom: url) else { return false }
        try? h.close()
        return true
    }

    static func modificationDate(_ url: URL) -> Date {
        ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date) ?? Date()
    }

    static func relativeDisplay(_ entryName: String) -> String {
        entryName.hasSuffix("/") ? String(entryName.dropLast()) : entryName
    }

    /// 清理超过 `olderThan` 的残留临时包（App 启动时调用）。
    @discardableResult
    public static func purgeStale(tempRoot: URL = FileManager.default.temporaryDirectory, olderThan: TimeInterval = 3600, now: Date = Date()) -> Int {
        let fm = FileManager.default
        guard let names = try? fm.contentsOfDirectory(atPath: tempRoot.path) else { return 0 }
        var removed = 0
        for name in names where name.hasPrefix(tempPrefix) {
            let url = tempRoot.appendingPathComponent(name)
            let modified = modificationDate(url)
            if now.timeIntervalSince(modified) > olderThan, (try? fm.removeItem(at: url)) != nil {
                removed += 1
            }
        }
        return removed
    }
}
