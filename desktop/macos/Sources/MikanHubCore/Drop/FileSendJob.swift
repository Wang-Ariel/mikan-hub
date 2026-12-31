import Foundation

/// 已通过预检、可以直接上传的一项（文件夹已打包为临时 zip）。
public struct PreparedUpload: Sendable {
    public let source: URL
    public let fileURL: URL
    public let filename: String?
    public let archive: PackedArchive?

    public init(source: URL, fileURL: URL, filename: String?, archive: PackedArchive?) {
        self.source = source
        self.fileURL = fileURL
        self.filename = filename
        self.archive = archive
    }
}

/// 多文件 / 文件夹发送：**先整批预检，再发第一项**。
/// 所有文件的可读性、大小检查与文件夹打包都在发出任何上传请求之前完成，任一项不通过就整批取消（保证 0 上传）；
/// 预检通过后逐项发送，部分失败只保留失败项，每项发送前确认会话仍是发起时那一个。
public enum FileSendJob {
    public static func prepare(_ urls: [URL]) throws -> [PreparedUpload] {
        var prepared: [PreparedUpload] = []
        var problems: [String] = []
        for url in urls {
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else {
                problems.append("「\(url.lastPathComponent)」已不存在")
                continue
            }
            do {
                if isDir.boolValue {
                    let archive = try FolderArchiver.pack(folder: url)
                    prepared.append(PreparedUpload(source: url, fileURL: archive.zipURL, filename: archive.filename, archive: archive))
                } else {
                    let resolved = try DropClient.preflight(fileURL: url)
                    prepared.append(PreparedUpload(source: url, fileURL: resolved, filename: url.lastPathComponent, archive: nil))
                }
            } catch {
                problems.append((error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
            }
        }
        guard problems.isEmpty else {
            cleanup(prepared)
            let shown = problems.prefix(3).joined(separator: "；")
            let more = problems.count > 3 ? "；…另有 \(problems.count - 3) 项" : ""
            throw MikanHubError.validation("已取消整批发送（未上传任何文件）：\(shown)\(more)")
        }
        return prepared
    }

    public static func cleanup(_ items: [PreparedUpload]) {
        for item in items { item.archive?.cleanup() }
    }

    public static func run(
        _ urls: [URL],
        client: DropClient,
        fromDeviceId: String,
        target: DropTarget,
        shouldContinue: () -> Bool = { true },
        onSent: (DropItem) -> Void = { _ in }
    ) async -> SendBatchResult {
        let prepared: [PreparedUpload]
        do {
            prepared = try prepare(urls)
        } catch {
            let reason = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return SendBatchResult(sent: [], failed: urls.map { SendFailure(url: $0, reason: reason, unauthorized: false) })
        }
        defer { cleanup(prepared) }
        let bySource = Dictionary(prepared.map { ($0.source, $0) }, uniquingKeysWith: { first, _ in first })
        return await SendBatch.run(urls, shouldContinue: shouldContinue) { url in
            guard let item = bySource[url] else { throw MikanHubError.validation("内部错误：缺少预检结果") }
            let sent = try await client.sendFile(fromDeviceId: fromDeviceId, target: target, fileURL: item.fileURL, filename: item.filename)
            onSent(sent)
        }
    }
}
