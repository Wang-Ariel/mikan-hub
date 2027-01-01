import Foundation

/// 主窗下载的暂存区：每个 WKDownload 先写进本次独占的临时目录（与下载目录同一卷），
/// 完成后用 `AtomicDownloader.moveExclusive` 独占移入下载目录（目标已存在则顺延编号，绝不覆盖）；
/// 失败或取消只删除自己的暂存目录，下载目录里的任何文件都不会被删除。
public struct WebShellDownloadStaging: Sendable, Equatable {
    /// 本次下载独占的暂存目录（由本实例创建）。
    public let directory: URL
    /// WebKit 写入的暂存文件（创建时不存在）。
    public let fileURL: URL
    /// 下载开始时的目标目录；之后修改设置只影响新的下载。
    public let destinationDirectory: URL
    /// 清洗后的文件名（已为 ` (n)` 后缀预留长度）。
    public let fileName: String

    /// 为一次下载创建暂存位置。文件名非法（路径分隔符、`.`、`..`）时抛 `WebShellDownloadError.pathTraversal`。
    public static func prepare(suggestedName: String, destinationDirectory: URL, fileManager: FileManager = .default) throws -> WebShellDownloadStaging {
        let planned: String = try WebShellDownloadPlanner.sanitizedFileName(suggestedName)
        let name: String = FileNameSanitizer.sanitize(planned, fallback: WebShellDownloadPlanner.fallbackName)
        try fileManager.createDirectory(at: destinationDirectory, withIntermediateDirectories: true)
        // 与下载目录同一卷的系统临时目录，保证完成后的移动是原子的 rename。
        let staging: URL = try fileManager.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destinationDirectory, create: true)
        let file: URL = staging.appendingPathComponent(name, isDirectory: false)
        return WebShellDownloadStaging(directory: staging, fileURL: file, destinationDirectory: destinationDirectory, fileName: name)
    }

    /// 下载完成：独占移入目标目录，返回最终路径。无论成功与否，调用方随后都要 `discard()` 清理暂存目录。
    public func finalize(primitives: RenamePrimitives = .system) throws -> URL {
        try AtomicDownloader.moveExclusive(fileURL, into: destinationDirectory, name: fileName, primitives: primitives)
    }

    /// 失败 / 取消：只删除本次的暂存目录。重复调用安全（已删除时什么都不做）。
    public func discard(fileManager: FileManager = .default) throws {
        if fileManager.fileExists(atPath: directory.path) {
            try fileManager.removeItem(at: directory)
        }
    }

    /// 同 `discard()`，但把失败转成给用户看的说明（nil 表示已清理），供窗口已关闭时的取消回调使用。
    public func discardReportingFailure(fileManager: FileManager = .default) -> String? {
        do {
            try discard(fileManager: fileManager)
            return nil
        } catch {
            return "未能清理下载「\(fileName)」的临时文件（\(error.localizedDescription)）：\(directory.path)"
        }
    }
}
