import Foundation

/// 主壳下载失败原因；全部显式抛出，由 UI 层提示用户，不静默改写目标位置。
public enum WebShellDownloadError: Error, Equatable, Sendable {
    /// 建议文件名包含路径分隔符或为 `.` / `..`。
    case pathTraversal(String)
    /// `name (1).ext` 到 `name (999).ext` 全部已存在。
    case tooManyConflicts(String)
    /// 计算出的目标不在下载目录内。
    case outsideDownloadsDirectory
}

extension WebShellDownloadError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .pathTraversal(let name):
            return "文件名「\(name)」包含路径分隔符，已拒绝保存"
        case .tooManyConflicts(let name):
            return "下载目录里已有太多名为「\(name)」的同名文件，请先清理后重试"
        case .outsideDownloadsDirectory:
            return "保存位置不在下载目录内，已拒绝保存"
        }
    }
}

/// 下载文件名清洗与目标路径决策（只依赖 Foundation，可单测）。
public struct WebShellDownloadPlanner: Sendable {
    public static let maxFileNameBytes: Int = 255
    public static let maxConflictIndex: Int = 999
    public static let fallbackName: String = "download"

    public let downloadsDirectory: URL
    private let fileExists: @Sendable (URL) -> Bool

    public init(downloadsDirectory: URL, fileExists: @escaping @Sendable (URL) -> Bool) {
        self.downloadsDirectory = downloadsDirectory
        self.fileExists = fileExists
    }

    /// 清洗建议文件名；含 `/`、`\` 或等于 `.`、`..` 时抛出 `.pathTraversal`。
    public static func sanitizedFileName(_ raw: String) throws -> String {
        if raw.contains("/") || raw.contains("\\") || raw == "." || raw == ".." {
            throw WebShellDownloadError.pathTraversal(raw)
        }
        var scalars: String.UnicodeScalarView = String.UnicodeScalarView()
        for scalar in raw.unicodeScalars {
            let isControl: Bool = CharacterSet.controlCharacters.contains(scalar)
            if isControl {
                continue
            }
            if scalar == ":" {
                scalars.append("_")
            } else {
                scalars.append(scalar)
            }
        }
        var name: String = String(scalars).trimmingCharacters(in: .whitespaces)
        while name.hasPrefix(".") {
            name.removeFirst()
        }
        if name.isEmpty {
            return fallbackName
        }
        let parts: (stem: String, ext: String) = splitExtension(name)
        return capped(stem: parts.stem, suffix: "", ext: parts.ext)
    }

    /// 返回下载目录内不冲突的目标路径；冲突时依次尝试 `name (n).ext`，超过 999 次抛错。
    public func destination(forSuggestedName raw: String) throws -> URL {
        let name: String = try Self.sanitizedFileName(raw)
        let parts: (stem: String, ext: String) = Self.splitExtension(name)
        var index: Int = 0
        while index <= Self.maxConflictIndex {
            let suffix: String = index == 0 ? "" : " (\(index))"
            let candidateName: String = Self.capped(stem: parts.stem, suffix: suffix, ext: parts.ext)
            let candidate: URL = downloadsDirectory.appendingPathComponent(candidateName, isDirectory: false)
            try validateParent(of: candidate)
            if !fileExists(candidate) {
                return candidate
            }
            index += 1
        }
        throw WebShellDownloadError.tooManyConflicts(name)
    }

    private func validateParent(of candidate: URL) throws {
        let parent: String = candidate.deletingLastPathComponent().standardizedFileURL.path
        let root: String = downloadsDirectory.standardizedFileURL.path
        if Self.trimTrailingSlash(parent) != Self.trimTrailingSlash(root) {
            throw WebShellDownloadError.outsideDownloadsDirectory
        }
    }

    static func trimTrailingSlash(_ path: String) -> String {
        var result: String = path
        while result.count > 1 && result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }

    /// 拆出扩展名（含点）；无扩展名或扩展名过长时 ext 为空。
    static func splitExtension(_ name: String) -> (stem: String, ext: String) {
        guard let dot: String.Index = name.lastIndex(of: "."), dot != name.startIndex else {
            return (name, "")
        }
        let stem: String = String(name[name.startIndex..<dot])
        let ext: String = String(name[dot...])
        if ext.utf8.count >= maxFileNameBytes / 2 {
            return (name, "")
        }
        return (stem, ext)
    }

    /// 按字符截断 stem，保证 stem + suffix + ext 不超过 255 个 UTF-8 字节，保留扩展名。
    static func capped(stem: String, suffix: String, ext: String) -> String {
        let reserved: Int = suffix.utf8.count + ext.utf8.count
        var trimmedStem: String = stem
        while !trimmedStem.isEmpty && trimmedStem.utf8.count + reserved > maxFileNameBytes {
            trimmedStem.removeLast()
        }
        if trimmedStem.isEmpty {
            trimmedStem = fallbackName
        }
        return trimmedStem + suffix + ext
    }
}
