import Foundation
#if canImport(Darwin)
import Darwin
#endif
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// 文件名清洗：只取最后一段、去控制字符与路径分隔符、去开头的点（杜绝 `..` 与隐藏文件）、
/// NFC 规范化、按 APFS 255 字节上限保留扩展名截断。结果永远是目标目录下的单个文件名。
public enum FileNameSanitizer {
    public static let maxNameBytes = 240

    public static func sanitize(_ raw: String?, fallback: String) -> String {
        var s = (raw ?? "").precomposedStringWithCanonicalMapping
        if let lastSep = s.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
            s = String(s[s.index(after: lastSep)...])
        }
        s = String(s.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }.map { Character($0) })
        s = s.replacingOccurrences(of: ":", with: "_")
        s = s.trimmingCharacters(in: .whitespaces)
        while s.hasPrefix(".") || s.hasPrefix(" ") { s.removeFirst() }
        while s.hasSuffix(".") || s.hasSuffix(" ") { s.removeLast() }
        if s.isEmpty { s = fallback }
        return truncate(s, maxBytes: maxNameBytes)
    }

    static func truncate(_ name: String, maxBytes: Int) -> String {
        guard name.utf8.count > maxBytes else { return name }
        let ns = name as NSString
        let ext = ns.pathExtension
        let safeExt = (!ext.isEmpty && ext.utf8.count <= 20) ? "." + ext : ""
        var stem = safeExt.isEmpty ? name : ns.deletingPathExtension
        while !stem.isEmpty && stem.utf8.count + safeExt.utf8.count > maxBytes {
            stem.removeLast()
        }
        if stem.isEmpty { stem = "file" }
        return stem + safeExt
    }

    /// `name.ext` → `name (n).ext`
    public static func numbered(_ name: String, _ n: Int) -> String {
        guard n > 0 else { return name }
        let ns = name as NSString
        let ext = ns.pathExtension
        if ext.isEmpty { return "\(name) (\(n))" }
        return "\(ns.deletingPathExtension) (\(n)).\(ext)"
    }
}

/// 独占改名所用的系统原语（可注入，便于单测「文件系统不支持独占改名」的分支）。返回 0 成功，否则返回 errno。
public struct RenamePrimitives: Sendable {
    public let renameExclusive: @Sendable (URL, URL) -> Int32
    public let hardLink: @Sendable (URL, URL) -> Int32
    public let unlink: @Sendable (URL) -> Int32

    public init(renameExclusive: @escaping @Sendable (URL, URL) -> Int32, hardLink: @escaping @Sendable (URL, URL) -> Int32, unlink: @escaping @Sendable (URL) -> Int32) {
        self.renameExclusive = renameExclusive
        self.hardLink = hardLink
        self.unlink = unlink
    }

    static func withPaths(_ a: URL, _ b: URL, _ body: (UnsafePointer<CChar>, UnsafePointer<CChar>) -> Int32) -> Int32 {
        a.withUnsafeFileSystemRepresentation { pa -> Int32 in
            b.withUnsafeFileSystemRepresentation { pb -> Int32 in
                guard let pa = pa, let pb = pb else { return EINVAL }
                return body(pa, pb)
            }
        }
    }

    public static let system = RenamePrimitives(
        renameExclusive: { src, dst in
            #if canImport(Darwin)
            return RenamePrimitives.withPaths(src, dst) { s, d in renamex_np(s, d, UInt32(RENAME_EXCL)) == 0 ? 0 : errno }
            #else
            return ENOTSUP
            #endif
        },
        hardLink: { src, dst in
            RenamePrimitives.withPaths(src, dst) { s, d in link(s, d) == 0 ? 0 : errno }
        },
        unlink: { url in
            url.withUnsafeFileSystemRepresentation { p -> Int32 in
                guard let p = p else { return EINVAL }
                #if canImport(Darwin)
                return Darwin.unlink(p) == 0 ? 0 : errno
                #else
                return Glibc.unlink(p) == 0 ? 0 : errno
                #endif
            }
        }
    )
}

public enum AtomicDownloader {
    /// 下载到目标目录：先流式写入目录内的隐藏 `.part`（实际接收字节硬上限：有声明大小时等于声明大小，否则 50 MB），
    /// 再做 Content-Length / 声明大小双重校验，最后独占改名；任何失败都删除半截文件。
    public static func download(
        transport: HTTPTransport,
        request: URLRequest,
        to directory: URL,
        suggestedName: String?,
        expectedSize: Int64?,
        primitives: RenamePrimitives = .system
    ) async throws -> URL {
        let fm = FileManager.default
        if let exp = expectedSize, exp > DropClient.maxFileBytes {
            throw MikanHubError.download("条目声明大小超过 50 MB 上限，已拒绝下载")
        }
        do {
            try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            throw MikanHubError.download("无法创建下载目录：\(error.localizedDescription)")
        }
        let declared = expectedSize ?? 0
        let cap: Int64 = declared > 0 ? declared : DropClient.maxFileBytes
        let partURL = directory.appendingPathComponent(".mikanhub-\(SecureRandom.hex(8)).part")
        let resp: HTTPResponse
        do {
            resp = try await transport.download(request, to: partURL, maxBytes: cap)
        } catch {
            try? fm.removeItem(at: partURL)
            if let e = error as? MikanHubError { throw e }
            throw MikanHubError.download("下载失败：\(error.localizedDescription)")
        }
        guard resp.isSuccess else {
            try? fm.removeItem(at: partURL)
            throw MikanHubError.fromResponse(status: resp.status, body: resp.body)
        }
        do {
            let contentLength = resp.contentLength
            if let cl = contentLength, cl < 0 {
                throw MikanHubError.download("响应 Content-Length 非法")
            }
            if let cl = contentLength, declared > 0, cl != declared {
                throw MikanHubError.download("文件长度冲突：响应 \(cl) 字节与条目声明 \(declared) 字节不一致，已放弃保存")
            }
            let actual = (try fm.attributesOfItem(atPath: partURL.path)[.size] as? NSNumber)?.int64Value ?? -1
            if let cl = contentLength, actual != cl {
                throw MikanHubError.download("文件下载不完整（应为 \(cl) 字节，实际 \(actual) 字节）")
            }
            if declared > 0, actual != declared {
                throw MikanHubError.download("文件长度校验失败（应为 \(declared) 字节，实际 \(actual) 字节）")
            }
            if actual <= 0 {
                throw MikanHubError.download("下载的文件为空")
            }
            let headerName = contentDispositionFilename(resp.header("content-disposition"))
            let raw = (suggestedName?.isEmpty == false) ? suggestedName : headerName
            let safe = FileNameSanitizer.sanitize(raw, fallback: "drop-file.bin")
            return try moveExclusive(partURL, into: directory, name: safe, primitives: primitives)
        } catch {
            try? fm.removeItem(at: partURL)
            if let e = error as? MikanHubError { throw e }
            throw MikanHubError.download("保存文件失败：\(error.localizedDescription)")
        }
    }

    /// 不覆盖任何已有文件：依次尝试 `name`、`name (1)`…，每次都是「目标不存在才成功」的原子操作。
    public static func moveExclusive(_ source: URL, into directory: URL, name: String, primitives: RenamePrimitives = .system) throws -> URL {
        for i in 0..<10_000 {
            let candidate = directory.appendingPathComponent(FileNameSanitizer.numbered(name, i), isDirectory: false)
            // 纵深防御：最终路径必须仍在下载目录内
            guard candidate.deletingLastPathComponent().standardizedFileURL.path == directory.standardizedFileURL.path else {
                throw MikanHubError.download("文件名不安全，已拒绝保存")
            }
            switch renameExclusive(source, candidate, primitives: primitives) {
            case .success:
                return candidate
            case .exists:
                continue
            case let .failed(msg):
                throw MikanHubError.download(msg)
            }
        }
        throw MikanHubError.download("下载目录中同名文件过多，无法保存")
    }

    enum RenameOutcome: Equatable {
        case success
        case exists
        case failed(String)
    }

    /// 首选 `renamex_np(RENAME_EXCL)`；文件系统不支持时退回「硬链接 + 删除源」（link 在目标存在时同样原子失败）；
    /// 两者都不支持时明确报错，绝不退化成可能覆盖的普通改名。
    static func renameExclusive(_ src: URL, _ dst: URL, primitives: RenamePrimitives) -> RenameOutcome {
        let rc = primitives.renameExclusive(src, dst)
        if rc == 0 { return .success }
        if rc == EEXIST { return .exists }
        guard rc == ENOTSUP || rc == EINVAL || rc == ENOSYS else {
            return .failed("保存文件失败：\(String(cString: strerror(rc)))")
        }
        let lrc = primitives.hardLink(src, dst)
        if lrc == 0 {
            let urc = primitives.unlink(src)
            guard urc == 0 else {
                // 源 .part 删不掉：回滚刚建立的硬链接，明确报错，不留下两份同一文件
                let rollback = primitives.unlink(dst)
                guard rollback == 0 else {
                    return .failed("保存文件失败：无法移除临时文件（\(String(cString: strerror(urc)))），且回滚也失败（\(String(cString: strerror(rollback)))），「\(dst.lastPathComponent)」可能需要手动删除")
                }
                return .failed("保存文件失败：无法移除临时文件（\(String(cString: strerror(urc)))），已回滚")
            }
            return .success
        }
        if lrc == EEXIST { return .exists }
        return .failed("下载目录所在的文件系统不支持安全的独占保存（无法保证不覆盖同名文件），请在设置里把下载目录换到本机磁盘")
    }

    /// 解析 `attachment; filename="a.txt"; filename*=UTF-8''%E4%B8%AD.txt`，优先 filename*。
    public static func contentDispositionFilename(_ header: String?) -> String? {
        guard let header = header else { return nil }
        var plain: String?
        for part in header.split(separator: ";") {
            let kv = part.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            guard kv.count == 2 else { continue }
            let key = kv[0].lowercased()
            if key == "filename*" {
                let v = kv[1]
                if let r = v.range(of: "''") {
                    let encoded = String(v[r.upperBound...])
                    if let decoded = encoded.removingPercentEncoding, !decoded.isEmpty { return decoded }
                }
            } else if key == "filename" {
                var v = kv[1]
                if v.hasPrefix("\""), v.hasSuffix("\""), v.count >= 2 { v = String(v.dropFirst().dropLast()) }
                plain = v
            }
        }
        return plain
    }
}
