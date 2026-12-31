import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// 传输层响应：头字段统一小写，便于大小写无关读取。
public struct HTTPResponse: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let body: Data
    public let url: URL?
    /// 原始 Set-Cookie（多个时逐条保留，不依赖逗号拼接）。
    public let setCookieHeaders: [String]

    public init(status: Int, headers: [String: String] = [:], body: Data = Data(), url: URL? = nil, setCookieHeaders: [String] = []) {
        self.status = status
        var lowered: [String: String] = [:]
        for (k, v) in headers { lowered[k.lowercased()] = v }
        self.headers = lowered
        self.body = body
        self.url = url
        self.setCookieHeaders = setCookieHeaders
    }

    public var isSuccess: Bool { (200..<300).contains(status) }

    public func header(_ name: String) -> String? { headers[name.lowercased()] }

    public var contentLength: Int64? {
        guard let raw = header("content-length")?.trimmingCharacters(in: .whitespaces), let n = Int64(raw) else { return nil }
        return n
    }
}

/// 流式读取时由回调决定继续还是停止。
public enum StreamControl: Sendable {
    case proceed
    case stop
}

/// 可替换的传输层：生产用 URLSession（不存 Cookie、不跟随重定向），单测用内存 Mock。
/// 所有方法都在调用方的任务里完成，不产生跨任务共享的流对象。
public protocol HTTPTransport: AnyObject, Sendable {
    func send(_ request: URLRequest) async throws -> HTTPResponse
    func upload(_ request: URLRequest, fromFile fileURL: URL) async throws -> HTTPResponse
    /// 2xx 时把正文写入 `destination`（文件必须尚不存在），实际接收字节一旦超过 `maxBytes` 立即中止并删除半截文件；
    /// 非 2xx 时不创建文件，返回的 `body` 为（截断到 64 KB 的）错误正文。
    func download(_ request: URLRequest, to destination: URL, maxBytes: Int64) async throws -> HTTPResponse
    /// 逐行读取流式正文（SSE，保留空行）。非 2xx 时不调用 `onLine`，直接返回带错误正文的响应；
    /// `onLine` 返回 `.stop` 时停止读取并断开连接。
    func stream(_ request: URLRequest, onLine: (String) async throws -> StreamControl) async throws -> HTTPResponse
}

/// 带硬上限的落盘写入器：独占创建（O_EXCL 语义）、累计字节超过上限立即失败，失败时由调用方 `discard()`。
public final class CappedFileWriter {
    public let url: URL
    public let maxBytes: Int64
    public private(set) var written: Int64 = 0
    private let handle: FileHandle
    private var buffer = Data()
    private var closed = false
    static let flushThreshold = 256 * 1024

    public init(url: URL, maxBytes: Int64) throws {
        self.url = url
        self.maxBytes = maxBytes
        let fd = url.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path = path else { return -1 }
            return open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        }
        guard fd >= 0 else {
            throw MikanHubError.download("无法创建临时文件（\(String(cString: strerror(errno)))）")
        }
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    deinit {
        if !closed { try? handle.close() }
    }

    public func append(_ chunk: Data) throws {
        guard !chunk.isEmpty else { return }
        guard written + Int64(chunk.count) <= maxBytes else {
            throw MikanHubError.download("接收的数据超过上限 \(ByteFormat.megabytes(maxBytes))，已中止下载")
        }
        written += Int64(chunk.count)
        buffer.append(chunk)
        if buffer.count >= CappedFileWriter.flushThreshold { try flush() }
    }

    public func append(byte: UInt8) throws {
        guard written + 1 <= maxBytes else {
            throw MikanHubError.download("接收的数据超过上限 \(ByteFormat.megabytes(maxBytes))，已中止下载")
        }
        written += 1
        buffer.append(byte)
        if buffer.count >= CappedFileWriter.flushThreshold { try flush() }
    }

    private func flush() throws {
        guard !buffer.isEmpty else { return }
        try handle.write(contentsOf: buffer)
        buffer.removeAll(keepingCapacity: true)
    }

    public func finish() throws {
        try flush()
        try handle.synchronize()
        closed = true
        try handle.close()
    }

    public func discard() {
        if !closed {
            closed = true
            try? handle.close()
        }
        try? FileManager.default.removeItem(at: url)
    }

    /// 在下载前拒绝明显超限的声明长度。
    public static func checkDeclaredLength(_ response: HTTPResponse, maxBytes: Int64) throws {
        if let cl = response.contentLength {
            guard cl >= 0 else { throw MikanHubError.download("响应 Content-Length 非法") }
            guard cl <= maxBytes else {
                throw MikanHubError.download("文件大小 \(ByteFormat.megabytes(cl)) 超过允许的 \(ByteFormat.megabytes(maxBytes))，已拒绝下载")
            }
        }
    }
}

#if canImport(Darwin)
/// 禁止自动跟随重定向：防止手动附加的 Cookie 被带到其他站点。
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

public final class URLSessionTransport: HTTPTransport, @unchecked Sendable {
    private let session: URLSession
    private let streamSession: URLSession
    public static let maxErrorBodyBytes = 64 * 1024

    public init(requestIdleTimeout: TimeInterval = 30, resourceTimeout: TimeInterval = 600) {
        let delegate = NoRedirectDelegate()
        session = URLSession(
            configuration: URLSessionTransport.makeConfiguration(idle: requestIdleTimeout, resource: resourceTimeout),
            delegate: delegate,
            delegateQueue: nil
        )
        // SSE：心跳 25 秒，空闲超时放宽到 75 秒；总时长不限
        streamSession = URLSession(
            configuration: URLSessionTransport.makeConfiguration(idle: 75, resource: 7 * 24 * 3600),
            delegate: delegate,
            delegateQueue: nil
        )
    }

    deinit {
        session.invalidateAndCancel()
        streamSession.invalidateAndCancel()
    }

    static func makeConfiguration(idle: TimeInterval, resource: TimeInterval) -> URLSessionConfiguration {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.urlCache = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.timeoutIntervalForRequest = idle
        cfg.timeoutIntervalForResource = resource
        cfg.waitsForConnectivity = false
        return cfg
    }

    static func makeResponse(_ response: URLResponse, body: Data) throws -> HTTPResponse {
        guard let http = response as? HTTPURLResponse else {
            throw MikanHubError.invalidResponse("服务器响应无效（非 HTTP）")
        }
        var headers: [String: String] = [:]
        var setCookies: [String] = []
        for (k, v) in http.allHeaderFields {
            guard let key = k as? String, let value = v as? String else { continue }
            headers[key] = value
        }
        // URLSession 会把多个 Set-Cookie 用逗号合并，这里按 cookie 边界拆回逐条（不会被 Expires 里的逗号切断）
        if let raw = http.value(forHTTPHeaderField: "Set-Cookie"), !raw.isEmpty {
            setCookies = CookieJar.splitCombinedSetCookie(raw)
        }
        return HTTPResponse(status: http.statusCode, headers: headers, body: body, url: http.url, setCookieHeaders: setCookies)
    }

    public func send(_ request: URLRequest) async throws -> HTTPResponse {
        let (data, response) = try await session.data(for: request)
        return try URLSessionTransport.makeResponse(response, body: data)
    }

    public func upload(_ request: URLRequest, fromFile fileURL: URL) async throws -> HTTPResponse {
        let (data, response) = try await session.upload(for: request, fromFile: fileURL)
        return try URLSessionTransport.makeResponse(response, body: data)
    }

    private static func readErrorBody(_ bytes: URLSession.AsyncBytes) async throws -> Data {
        var body = Data()
        for try await b in bytes {
            body.append(b)
            if body.count >= maxErrorBodyBytes { break }
        }
        return body
    }

    public func download(_ request: URLRequest, to destination: URL, maxBytes: Int64) async throws -> HTTPResponse {
        let (bytes, response) = try await session.bytes(for: request)
        let head = try URLSessionTransport.makeResponse(response, body: Data())
        guard head.isSuccess else {
            let body = try await URLSessionTransport.readErrorBody(bytes)
            bytes.task.cancel()
            return try URLSessionTransport.makeResponse(response, body: body)
        }
        do {
            try CappedFileWriter.checkDeclaredLength(head, maxBytes: maxBytes)
        } catch {
            bytes.task.cancel()
            throw error
        }
        let writer = try CappedFileWriter(url: destination, maxBytes: maxBytes)
        do {
            for try await b in bytes {
                try writer.append(byte: b)
            }
            try writer.finish()
        } catch {
            bytes.task.cancel()
            writer.discard()
            throw error
        }
        return head
    }

    public func stream(_ request: URLRequest, onLine: (String) async throws -> StreamControl) async throws -> HTTPResponse {
        let (bytes, response) = try await streamSession.bytes(for: request)
        let head = try URLSessionTransport.makeResponse(response, body: Data())
        guard head.isSuccess else {
            let body = try await URLSessionTransport.readErrorBody(bytes)
            bytes.task.cancel()
            return try URLSessionTransport.makeResponse(response, body: body)
        }
        defer { bytes.task.cancel() }
        var splitter = LineSplitter()
        for try await b in bytes {
            if let line = splitter.push(b), try await onLine(line) == .stop {
                return head
            }
        }
        if let last = splitter.flush() {
            _ = try await onLine(last)
        }
        return head
    }
}
#endif

/// 按字节切行：支持 \n、\r\n 与单独 \r（SSE 规范三种换行），保留空行。单行上限 1 MB，超长直接截断防内存膨胀。
public struct LineSplitter: Sendable {
    private var buffer: [UInt8] = []
    private var lastWasCR = false
    public static let maxLineBytes = 1 << 20

    public init() {}

    public mutating func push(_ byte: UInt8) -> String? {
        if byte == 0x0A {
            if lastWasCR {
                lastWasCR = false
                return nil
            }
            return take()
        }
        if byte == 0x0D {
            lastWasCR = true
            return take()
        }
        lastWasCR = false
        if buffer.count < LineSplitter.maxLineBytes {
            buffer.append(byte)
        }
        return nil
    }

    public mutating func flush() -> String? {
        guard !buffer.isEmpty else { return nil }
        return take()
    }

    private mutating func take() -> String {
        let line = String(decoding: buffer, as: UTF8.self)
        buffer.removeAll(keepingCapacity: true)
        return line
    }
}
