import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// 「小橘传书」原生 API 客户端，严格对齐 `family-hub/drop-relay.js`：
/// - `POST /api/drop/devices/register` `{ deviceId, deviceName, platform: "mac" }`
/// - `GET  /api/drop/devices?device=<本机>`（注意查询参数名是 `device`）
/// - `GET  /api/drop/items?device=<本机>&direction=incoming&limit=N`
/// - `POST /api/drop/items`：JSON `{ fromDeviceId, toDeviceId?, toUserId?, text }` 或 multipart（`fromDeviceId`、目标字段、`filename`、`file`）
/// - `GET  /api/drop/items/:id/file`、`DELETE /api/drop/items/:id`
/// - `GET  /api/drop/events?deviceId=<本机>`（SSE：ready / drop / delete / devices / device_removed / `: ping`）
public struct IncomingPage: Equatable, Sendable {
    public let items: [DropItem]
    /// 返回条数达到上限：更早的条目可能没有补收到，需要明确提示用户。
    public let truncated: Bool
    public let limit: Int

    public init(items: [DropItem], truncated: Bool, limit: Int) {
        self.items = items
        self.truncated = truncated
        self.limit = limit
    }
}

public final class DropClient: Sendable {
    public static let platform = "mac"
    public static let maxFileBytes: Int64 = 50 * 1024 * 1024
    public static let maxTextChars = 100_000
    /// 服务端 `express.json({ limit: "256kb" })`：JSON 请求体（含字段名与转义）不能超过 256 KB。
    public static let maxJSONBodyBytes = 256 * 1024
    /// 服务端 `GET /api/drop/items` 的 limit 上限。
    public static let maxIncomingLimit = 200

    private let api: APIClient

    public init(api: APIClient) {
        self.api = api
    }

    public var apiClient: APIClient { api }

    // MARK: Devices

    @discardableResult
    public func registerDevice(deviceId: String, deviceName: String) async throws -> DropDevice {
        guard AppConfig.isValidDeviceId(deviceId) else { throw MikanHubError.validation("设备标识无效") }
        let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let resp = try await api.sendJSON("POST", "/api/drop/devices/register", body: [
            "deviceId": deviceId,
            "deviceName": name.isEmpty ? "Mac" : String(name.prefix(40)),
            "platform": DropClient.platform,
        ])
        let root = try APIClient.parseObject(resp.body)
        let devObj = JSONValue.object(root, "device") ?? root
        let meId = JSONValue.string(JSONValue.object(root, "me"), "id")
        return DropParser.device(devObj, defaultUserId: meId, defaultUserName: nil, currentDeviceId: deviceId)
    }

    public func fetchDirectory(currentDeviceId: String) async throws -> DropDirectory {
        let root = try await api.getJSON("/api/drop/devices?device=\(DropClient.query(currentDeviceId))")
        return DropParser.directory(root, fallbackCurrentDeviceId: currentDeviceId)
    }

    // MARK: Items

    /// 离线补收：只拉发给本人的条目（本机定向 + 不限设备），不会被自己的发件挤出 limit。
    public func fetchIncoming(currentDeviceId: String, limit: Int = DropClient.maxIncomingLimit) async throws -> IncomingPage {
        let n = min(DropClient.maxIncomingLimit, max(1, limit))
        let root = try await api.getJSON("/api/drop/items?device=\(DropClient.query(currentDeviceId))&direction=incoming&limit=\(n)")
        let raw = JSONValue.array(root, "items") ?? []
        return IncomingPage(items: DropParser.items(root), truncated: raw.count >= n, limit: n)
    }

    /// 改名走服务端 `PATCH /api/drop/devices/:id { name }`（登记接口不会修改已存在设备的名字）。
    @discardableResult
    public func renameDevice(deviceId: String, name: String) async throws -> DropDevice {
        guard AppConfig.isValidDeviceId(deviceId) else { throw MikanHubError.validation("设备标识无效") }
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { throw MikanHubError.validation("设备名称不能为空") }
        let resp = try await api.sendJSON("PATCH", "/api/drop/devices/\(DropClient.query(deviceId))", body: ["name": String(clean.prefix(40))])
        let root = try APIClient.parseObject(resp.body)
        let devObj = JSONValue.object(root, "device") ?? root
        return DropParser.device(devObj, defaultUserId: nil, defaultUserName: nil, currentDeviceId: deviceId)
    }

    @discardableResult
    public func sendText(fromDeviceId: String, target: DropTarget, text: String) async throws -> DropItem {
        try DropClient.validate(target)
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw MikanHubError.validation("文字内容不能为空")
        }
        guard text.utf16.count <= DropClient.maxTextChars else {
            throw MikanHubError.validation("文字不能超过 \(DropClient.maxTextChars) 字，请改为发送文件")
        }
        var body: [String: Any] = ["fromDeviceId": fromDeviceId, "text": text]
        for (k, v) in DropClient.targetFields(target) { body[k] = v }
        try DropClient.validateJSONBodySize(body)
        let resp = try await api.sendJSON("POST", "/api/drop/items", body: body)
        return try DropParser.itemResponse(try APIClient.parseObject(resp.body))
    }

    @discardableResult
    public func sendFile(fromDeviceId: String, target: DropTarget, fileURL originalURL: URL, filename overrideName: String? = nil) async throws -> DropItem {
        try DropClient.validate(target)
        let fileURL = try DropClient.preflight(fileURL: originalURL)
        let name = FileNameSanitizer.sanitize(overrideName ?? originalURL.lastPathComponent, fallback: "file.bin")
        var fields: [(String, String)] = [("fromDeviceId", fromDeviceId)]
        fields.append(contentsOf: DropClient.targetFields(target))
        fields.append(("filename", name))
        let multipart = try MultipartFile.build(fields: fields, sourceFile: fileURL, filename: name, mimeType: MimeTypes.guess(name))
        defer { multipart.cleanup() }

        var req = try api.makeRequest("POST", "/api/drop/items")
        req.setValue(multipart.contentType, forHTTPHeaderField: "Content-Type")
        req.setValue(String(multipart.contentLength), forHTTPHeaderField: "Content-Length")
        req.timeoutInterval = 600
        let resp = try await api.transport.upload(req, fromFile: multipart.fileURL)
        if let u = req.url { try? api.vault.absorb(setCookieHeaders: resp.setCookieHeaders, requestURL: u) }
        guard resp.isSuccess else { throw MikanHubError.fromResponse(status: resp.status, body: resp.body) }
        return try DropParser.itemResponse(try APIClient.parseObject(resp.body))
    }

    /// 上传前检查（不发任何请求）：用户亲自选中的单个文件允许是替身 / 符号链接，按其指向的实际文件检查；
    /// 必须是存在的普通文件、1 字节 ~ 50 MB，并且真的能打开读取。返回实际要读取的文件地址。
    @discardableResult
    public static func preflight(fileURL originalURL: URL) throws -> URL {
        let fileURL = originalURL.resolvingSymlinksInPath()
        let name = originalURL.lastPathComponent
        let attrs: [FileAttributeKey: Any]
        do {
            attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        } catch {
            throw MikanHubError.validation("找不到要发送的文件「\(name)」")
        }
        guard (attrs[.type] as? FileAttributeType) == .typeRegular else {
            throw MikanHubError.validation("「\(name)」不是普通文件")
        }
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        guard size > 0 else { throw MikanHubError.validation("不能发送空文件（0 字节）：「\(name)」") }
        guard size <= maxFileBytes else {
            throw MikanHubError.validation("文件「\(name)」\(ByteFormat.megabytes(size)) 超过 50 MB 上限")
        }
        guard let handle = try? FileHandle(forReadingFrom: fileURL) else {
            throw MikanHubError.validation("没有权限读取「\(name)」")
        }
        try? handle.close()
        return fileURL
    }

    /// 剪贴板图片等内存数据：先写入 0600 临时文件再走同一条上传管线，结束后删除。
    @discardableResult
    public func sendData(fromDeviceId: String, target: DropTarget, data: Data, filename: String) async throws -> DropItem {
        guard !data.isEmpty else { throw MikanHubError.validation("不能发送空内容") }
        guard Int64(data.count) <= DropClient.maxFileBytes else {
            throw MikanHubError.validation("内容 \(ByteFormat.megabytes(Int64(data.count))) 超过 50 MB 上限")
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("mikanhub-clip-\(SecureRandom.hex(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: dir) }
        let safe = FileNameSanitizer.sanitize(filename, fallback: "clipboard.png")
        let tmp = dir.appendingPathComponent(safe)
        try data.write(to: tmp, options: [.withoutOverwriting])
        return try await sendFile(fromDeviceId: fromDeviceId, target: target, fileURL: tmp, filename: safe)
    }

    public func deleteItem(id: String) async throws {
        guard DropClient.isValidItemId(id) else { throw MikanHubError.validation("无效的条目 ID") }
        let req = try api.makeRequest("DELETE", "/api/drop/items/\(id)")
        try await api.perform(req)
    }

    /// 下载附件到目标目录（`.part` 临时文件 + 双重长度校验 + 不覆盖的原子改名）。
    public func download(item: DropItem, to directory: URL) async throws -> URL {
        guard DropClient.isValidItemId(item.id) else { throw MikanHubError.validation("无效的条目 ID") }
        let req = try api.makeRequest("GET", "/api/drop/items/\(item.id)/file?download=1", accept: "*/*")
        return try await AtomicDownloader.download(transport: api.transport, request: req, to: directory, suggestedName: item.filename, expectedSize: item.size > 0 ? item.size : nil)
    }

    public func eventsRequest(currentDeviceId: String) throws -> URLRequest {
        var req = try api.makeRequest("GET", "/api/drop/events?deviceId=\(DropClient.query(currentDeviceId))", accept: "text/event-stream")
        req.timeoutInterval = 75
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return req
    }

    // MARK: Helpers

    /// 单一路由字段构造：设备目标发 `toDeviceId`（有 userId 时一并发 `toUserId` 消歧），家人目标只发 `toUserId`。
    public static func targetFields(_ target: DropTarget) -> [(String, String)] {
        switch target.kind {
        case .device:
            var out: [(String, String)] = [("toDeviceId", target.deviceId ?? "")]
            if let uid = target.userId, !uid.isEmpty { out.append(("toUserId", uid)) }
            return out
        case .familyMember:
            return [("toUserId", target.userId ?? "")]
        }
    }

    /// 按 UTF-8 编码后的真实 JSON 字节数校验（中文 / emoji 每字 3–4 字节，转义还会再变长）。
    static func validateJSONBodySize(_ body: [String: Any]) throws {
        let data = try APIClient.jsonBody(body)
        guard data.count <= maxJSONBodyBytes else {
            throw MikanHubError.validation("文字内容编码后约 \(ByteFormat.human(Int64(data.count)))，超过服务器 256 KB 上限，请改为发送文件")
        }
    }

    static func validate(_ target: DropTarget) throws {
        switch target.kind {
        case .device:
            guard let d = target.deviceId, AppConfig.isValidDeviceId(d) else { throw MikanHubError.validation("目标设备 ID 无效") }
        case .familyMember:
            guard let u = target.userId, !u.isEmpty else { throw MikanHubError.validation("目标家人无效") }
        }
    }

    static func isValidItemId(_ id: String) -> Bool {
        id.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil
    }

    static func query(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }
}

public enum MimeTypes {
    private static let map: [String: String] = [
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
        "heic": "image/heic", "heif": "image/heif", "avif": "image/avif", "bmp": "image/bmp",
        "pdf": "application/pdf", "txt": "text/plain", "md": "text/markdown", "json": "application/json",
        "zip": "application/zip", "mp4": "video/mp4", "mov": "video/quicktime", "mp3": "audio/mpeg", "m4a": "audio/mp4",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ]

    public static func guess(_ filename: String) -> String {
        let ext = (filename as NSString).pathExtension.lowercased()
        return map[ext] ?? "application/octet-stream"
    }
}
