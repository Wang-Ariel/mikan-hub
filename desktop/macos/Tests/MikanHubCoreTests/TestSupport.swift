import Foundation
@testable import MikanHubCore
import XCTest

/// 内存传输层：按请求回放预设响应，并记录所有请求（含正文 / 上传文件内容），用于校验协议契约。
final class MockTransport: HTTPTransport, @unchecked Sendable {
    struct Recorded {
        let request: URLRequest
        let body: Data?
        var method: String { request.httpMethod ?? "GET" }
        var url: URL { request.url! }
        var path: String { url.path }
        var query: [String: String] {
            var out: [String: String] = [:]
            for item in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
                out[item.name] = item.value ?? ""
            }
            return out
        }

        func header(_ name: String) -> String? { request.value(forHTTPHeaderField: name) }

        var json: [String: Any] {
            guard let b = body, let obj = try? JSONSerialization.jsonObject(with: b) as? [String: Any] else { return [:] }
            return obj
        }

        var bodyText: String { body.flatMap { String(data: $0, encoding: .utf8) } ?? "" }
    }

    private let lock = NSLock()
    private var recorded: [Recorded] = []
    var handler: (Recorded) throws -> HTTPResponse = { _ in HTTPResponse(status: 404) }
    var downloadHandler: (Recorded) throws -> (Data?, HTTPResponse) = { _ in (nil, HTTPResponse(status: 404)) }
    var linesHandler: (Recorded) throws -> (HTTPResponse, [String]) = { _ in (HTTPResponse(status: 404), []) }
    let tempDir: URL

    init() {
        tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mikanhub-mock-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    deinit {
        try? FileManager.default.removeItem(at: tempDir)
    }

    var requests: [Recorded] {
        lock.lock(); defer { lock.unlock() }
        return recorded
    }

    func requests(path: String) -> [Recorded] {
        requests.filter { $0.path == path }
    }

    private func record(_ r: URLRequest, body: Data?) -> Recorded {
        let rec = Recorded(request: r, body: body)
        lock.lock()
        recorded.append(rec)
        lock.unlock()
        return rec
    }

    func send(_ request: URLRequest) async throws -> HTTPResponse {
        try handler(record(request, body: request.httpBody))
    }

    func upload(_ request: URLRequest, fromFile fileURL: URL) async throws -> HTTPResponse {
        let data = try Data(contentsOf: fileURL)
        return try handler(record(request, body: data))
    }

    /// 与生产实现相同的落盘语义：真实的 `CappedFileWriter`（独占创建 + 硬上限），分块写入。
    func download(_ request: URLRequest, to destination: URL, maxBytes: Int64) async throws -> HTTPResponse {
        let (data, resp) = try downloadHandler(record(request, body: nil))
        guard resp.isSuccess, let data = data else { return resp }
        try CappedFileWriter.checkDeclaredLength(resp, maxBytes: maxBytes)
        let writer = try CappedFileWriter(url: destination, maxBytes: maxBytes)
        do {
            let step = max(1, data.count / 3)
            var offset = 0
            while offset < data.count {
                let end = min(data.count, offset + step)
                try writer.append(data.subdata(in: offset..<end))
                offset = end
            }
            try writer.finish()
        } catch {
            writer.discard()
            throw error
        }
        return resp
    }

    func stream(_ request: URLRequest, onLine: (String) async throws -> StreamControl) async throws -> HTTPResponse {
        let (resp, lines) = try linesHandler(record(request, body: nil))
        guard resp.isSuccess else { return resp }
        for line in lines {
            if try await onLine(line) == .stop { break }
        }
        return resp
    }
}

enum Fixtures {
    static let server = "https://hub.example.com"
    static let meId = "user-me"
    static let momId = "user-mom"
    static let dadId = "user-dad"
    static let thisDevice = "macdevice0000000000000000000001"
    static let phoneDevice = "iphonedevice00000000000000000001"
    static let momPhone = "momphone000000000000000000000001"
    static let itemId = "0123456789abcdef0123456789abcdef"

    static func json(_ status: Int, _ object: Any, headers: [String: String] = [:], setCookie: [String] = []) -> HTTPResponse {
        let data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
        var h = headers
        h["Content-Type"] = "application/json"
        return HTTPResponse(status: status, headers: h, body: data, url: nil, setCookieHeaders: setCookie)
    }

    /// 与 `drop-relay.js` 中 `GET /api/drop/devices` 的真实响应结构一致（含旧别名字段）。
    static func devicesResponse(phoneOnline: Bool = true, includeMomPhone: Bool = true, currentDeviceId: String? = thisDevice) -> [String: Any] {
        var family: [[String: Any]] = []
        if includeMomPhone {
            family.append(["id": momPhone, "name": "妈妈的 iPhone", "platform": "iphone", "online": false, "lastSeenAt": 1_700_000_000_000, "isThis": false, "userId": momId, "userName": "妈妈"])
        }
        let mine: [[String: Any]] = [
            ["id": thisDevice, "name": "我的 MacBook", "platform": "mac", "online": true, "lastSeenAt": 1_700_000_100_000, "isThis": true],
            ["id": phoneDevice, "name": "我的 iPhone", "platform": "iphone", "online": phoneOnline, "lastSeenAt": 1_700_000_050_000, "isThis": false],
        ]
        return [
            "me": ["id": meId, "displayName": "我"],
            "currentDeviceId": currentDeviceId.map { $0 as Any } ?? NSNull(),
            "myDevices": mine,
            "familyDevices": family,
            "familyMembers": [
                ["userId": dadId, "name": "爸爸", "devicesCount": 0],
                ["userId": momId, "name": "妈妈", "devicesCount": includeMomPhone ? 1 : 0],
            ],
            "thisDeviceId": currentDeviceId.map { $0 as Any } ?? NSNull(),
            "mine": mine,
            "family": [],
        ]
    }

    static func item(id: String = itemId, kind: String = "text", text: String? = "你好", filename: String? = nil, size: Int64 = 6,
                     fromUser: String = momId, fromDevice: String = momPhone, toUser: String = meId, toDevice: String? = nil,
                     outgoing: Bool = false, incoming: Bool = true, toThisDevice: Bool = true, createdAt: Int64 = 1_700_000_000_000) -> [String: Any] {
        var o: [String: Any] = [
            "id": id,
            "kind": kind,
            "from": ["userId": fromUser, "userName": "妈妈", "deviceId": fromDevice, "deviceName": "妈妈的 iPhone"],
            "to": ["userId": toUser, "userName": "我", "deviceId": toDevice.map { $0 as Any } ?? NSNull(), "deviceName": ""] as [String: Any],
            "toAnyDevice": toDevice == nil,
            "outgoing": outgoing,
            "incoming": incoming,
            "toThisDevice": toThisDevice,
            "createdAt": createdAt,
            "expiresAt": createdAt + 86_400_000,
            "contentUrl": "/api/drop/items/\(id)/content",
        ]
        if kind == "text" {
            o["text"] = text ?? ""
            o["size"] = size
        } else {
            o["filename"] = filename ?? "file.bin"
            o["mimeType"] = "application/octet-stream"
            o["size"] = size
        }
        return o
    }

    static func parsedItem(_ dict: [String: Any]) -> DropItem {
        DropParser.item(dict)!
    }
}

struct Harness {
    let transport = MockTransport()
    let store: InMemoryConfigStore
    let secure = InMemorySecureDataStore()
    let vault: SessionVault
    let api: APIClient

    init(server: String = Fixtures.server, signedIn: Bool = true, downloadDirectory: String = "") {
        store = InMemoryConfigStore(AppConfig(serverUrl: server, deviceId: Fixtures.thisDevice, deviceName: "我的 MacBook", downloadDirectory: downloadDirectory))
        vault = SessionVault(store: secure)
        let s = store
        api = APIClient(transport: transport, vault: vault, userAgent: "MikanHub-macOS/test") { s.load().serverBaseURL }
        if signedIn {
            let cookie = StoredCookie(name: "access_token", value: "session-token", domain: "hub.example.com", path: "/", expiresAt: Date().addingTimeInterval(3600), secure: true, httpOnly: true, hostOnly: true)
            try? vault.save(StoredSession(serverUrl: server, cookies: [cookie], userId: Fixtures.meId, userDisplayName: "我"))
        }
    }
}

/// 线程安全的可变盒子：`@Sendable` 闭包（时钟、睡眠函数、回调）里需要改状态时使用。
final class Box<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: T

    init(_ value: T) { stored = value }

    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); defer { lock.unlock() }; stored = newValue }
    }

    func mutate(_ body: (inout T) -> Void) {
        lock.lock(); defer { lock.unlock() }
        body(&stored)
    }
}

func makeTempDir(_ name: String = "t") throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("mikanhub-test-\(name)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

func write(_ text: String, to url: URL) throws {
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data(text.utf8).write(to: url)
}

func assertThrowsAsync<T>(_ expression: @autoclosure () async throws -> T, file: StaticString = #filePath, line: UInt = #line, _ check: (Error) -> Void = { _ in }) async {
    do {
        _ = try await expression()
        XCTFail("预期抛出错误，但成功返回", file: file, line: line)
    } catch {
        check(error)
    }
}
