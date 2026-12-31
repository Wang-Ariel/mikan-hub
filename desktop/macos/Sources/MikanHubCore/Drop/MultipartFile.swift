import Foundation

/// 把 multipart/form-data 正文流式写入临时文件（不把 50 MB 文件整个读进内存），上传完成或失败后由调用方 `cleanup()`。
/// 字段顺序与服务端 `streamMultipart` 期望一致：文本字段在前，唯一的 `file` 分段在最后。
public struct MultipartFile {
    public let fileURL: URL
    public let boundary: String
    public let contentLength: Int64

    public var contentType: String { "multipart/form-data; boundary=\(boundary)" }

    public func cleanup() {
        try? FileManager.default.removeItem(at: fileURL)
    }

    public static func build(
        fields: [(String, String)],
        fileField: String = "file",
        sourceFile: URL,
        filename: String,
        mimeType: String,
        tempDirectory: URL = FileManager.default.temporaryDirectory
    ) throws -> MultipartFile {
        let boundary = "MikanHubBoundary" + SecureRandom.hex(16)
        let out = tempDirectory.appendingPathComponent("mikanhub-upload-\(SecureRandom.hex(8)).multipart")
        guard FileManager.default.createFile(atPath: out.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw MikanHubError.io("无法创建上传临时文件")
        }
        do {
            let writer = try FileHandle(forWritingTo: out)
            defer { try? writer.close() }
            var head = Data()
            for (name, value) in fields {
                head.append("--\(boundary)\r\n".data(using: .utf8)!)
                head.append("Content-Disposition: form-data; name=\"\(escapeQuoted(name))\"\r\n\r\n".data(using: .utf8)!)
                head.append(value.data(using: .utf8)!)
                head.append("\r\n".data(using: .utf8)!)
            }
            head.append("--\(boundary)\r\n".data(using: .utf8)!)
            head.append(contentDisposition(field: fileField, filename: filename).data(using: .utf8)!)
            head.append("Content-Type: \(mimeType)\r\n\r\n".data(using: .utf8)!)
            try writer.write(contentsOf: head)

            let reader = try FileHandle(forReadingFrom: sourceFile)
            defer { try? reader.close() }
            while true {
                let chunk = try reader.read(upToCount: 256 * 1024) ?? Data()
                if chunk.isEmpty { break }
                try writer.write(contentsOf: chunk)
            }
            try writer.write(contentsOf: "\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        } catch {
            try? FileManager.default.removeItem(at: out)
            if let e = error as? MikanHubError { throw e }
            throw MikanHubError.io("准备上传内容失败：\(error.localizedDescription)")
        }
        let size = (try? FileManager.default.attributesOfItem(atPath: out.path)[.size] as? NSNumber)?.int64Value ?? 0
        return MultipartFile(fileURL: out, boundary: boundary, contentLength: size)
    }

    /// RFC 6266 / 7578：ASCII 兜底名 + `filename*=UTF-8''…`，服务端优先解析 filename*，中文文件名不乱码。
    static func contentDisposition(field: String, filename: String) -> String {
        let ascii = String(filename.unicodeScalars.map { scalar -> Character in
            (scalar.value >= 0x20 && scalar.value < 0x7F && scalar != "\"" && scalar != "\\" && scalar != "%") ? Character(scalar) : "_"
        })
        let encoded = filename.addingPercentEncoding(withAllowedCharacters: rfc5987Allowed) ?? ascii
        return "Content-Disposition: form-data; name=\"\(escapeQuoted(field))\"; filename=\"\(ascii.isEmpty ? "file" : ascii)\"; filename*=UTF-8''\(encoded)\r\n"
    }

    static let rfc5987Allowed: CharacterSet = {
        var set = CharacterSet()
        set.insert(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$&+-.^_`|~")
        return set
    }()

    static func escapeQuoted(_ s: String) -> String {
        s.replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: "\"", with: "_")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
    }
}
