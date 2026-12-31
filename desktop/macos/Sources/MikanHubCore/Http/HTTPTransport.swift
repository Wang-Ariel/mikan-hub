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

/// 可替换的传输层：生产用 URLSession（不存 Cookie、不跟随重定向），单测用内存 Mock。
public protocol HTTPTransport: AnyObject {
    func send(_ request: URLRequest) async throws -> HTTPResponse
    func upload(_ request: URLRequest, fromFile fileURL: URL) async throws -> HTTPResponse
    /// 下载到传输层临时文件；调用方负责移动或删除该文件。非 2xx 时返回的 response.body 为错误正文，fileURL 为 nil。
    func download(_ request: URLRequest) async throws -> (fileURL: URL?, response: HTTPResponse)
    /// 逐行读取流式正文（SSE），保留空行（事件分隔符）；非 2xx 时 lines 为空、response.body 为错误正文。
    func lines(_ request: URLRequest) async throws -> (response: HTTPResponse, lines: AsyncThrowingStream<String, Error>)
}

#if canImport(Darwin)
/// 禁止自动跟随重定向：防止手动附加的 Cookie 被带到其他站点。
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public final class URLSessionTransport: HTTPTransport {
    private let session: URLSession
    private let streamSession: URLSession
    private let delegate: NoRedirectDelegate
    public static let maxErrorBodyBytes = 64 * 1024

    public init(requestIdleTimeout: TimeInterval = 30, resourceTimeout: TimeInterval = 600) {
        let delegate = NoRedirectDelegate()
        self.delegate = delegate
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

    public func download(_ request: URLRequest) async throws -> (fileURL: URL?, response: HTTPResponse) {
        let (tmp, response) = try await session.download(for: request)
        let head = try URLSessionTransport.makeResponse(response, body: Data())
        if head.isSuccess {
            return (tmp, head)
        }
        let body = (try? Data(contentsOf: tmp)).map { Data($0.prefix(URLSessionTransport.maxErrorBodyBytes)) } ?? Data()
        try? FileManager.default.removeItem(at: tmp)
        return (nil, try URLSessionTransport.makeResponse(response, body: body))
    }

    public func lines(_ request: URLRequest) async throws -> (response: HTTPResponse, lines: AsyncThrowingStream<String, Error>) {
        let (bytes, response) = try await streamSession.bytes(for: request)
        let head = try URLSessionTransport.makeResponse(response, body: Data())
        guard head.isSuccess else {
            var body = Data()
            for try await b in bytes {
                body.append(b)
                if body.count >= URLSessionTransport.maxErrorBodyBytes { break }
            }
            bytes.task.cancel()
            return (try URLSessionTransport.makeResponse(response, body: body), AsyncThrowingStream<String, Error> { $0.finish() })
        }
        let task = bytes.task
        let stream = AsyncThrowingStream<String, Error> { continuation in
            let reader = Task {
                var splitter = LineSplitter()
                do {
                    for try await b in bytes {
                        if let line = splitter.push(b) {
                            continuation.yield(line)
                        }
                    }
                    if let last = splitter.flush() {
                        continuation.yield(last)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                reader.cancel()
                task.cancel()
            }
        }
        return (head, stream)
    }
}
#endif

/// 按字节切行：支持 \n、\r\n 与单独 \r（SSE 规范三种换行），保留空行。单行上限 1 MB，超长直接截断防内存膨胀。
public struct LineSplitter {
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
