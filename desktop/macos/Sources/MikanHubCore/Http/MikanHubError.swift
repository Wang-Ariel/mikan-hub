import Foundation

/// 统一错误：所有面向用户的文案都是可直接展示的中文，绝不吞掉失败原因。
public enum MikanHubError: Error, Equatable, LocalizedError, Sendable {
    /// 服务器返回非 2xx。`code` 对应服务端 JSON 的 `error` 字段（如 `auth_required`、`file_too_large`）。
    case api(status: Int, code: String, message: String)
    case invalidConfiguration(String)
    case invalidResponse(String)
    case unauthenticated
    case validation(String)
    case io(String)
    case packaging(PackagingFailure)
    case download(String)
    case keychain(String)
    /// 环境层面无法访问钥匙串（与读写失败区分），见 `KeychainStore.unavailableStatuses`。
    case keychainUnavailable(status: Int32, message: String)

    public var errorDescription: String? {
        switch self {
        case let .api(status, code, message):
            if !message.isEmpty { return message }
            return "服务器返回错误（\(status) \(code)）"
        case let .invalidConfiguration(m), let .invalidResponse(m), let .validation(m), let .io(m), let .download(m), let .keychain(m):
            return m
        case .unauthenticated:
            return "登录状态已失效，请在设置中重新授权登录"
        case let .packaging(f):
            return f.message
        case let .keychainUnavailable(_, message):
            return message
        }
    }

    public var httpStatus: Int? {
        if case let .api(status, _, _) = self { return status }
        return nil
    }

    public var isUnauthorized: Bool {
        if case .unauthenticated = self { return true }
        if case let .api(status, _, _) = self { return status == 401 }
        return false
    }

    /// 从服务端错误响应 `{ statusCode, error, message }` 构造；解析失败时保留状态码兜底文案。
    public static func fromResponse(status: Int, body: Data) -> MikanHubError {
        var code = "http_\(status)"
        var message = ""
        if let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
            if let c = obj["error"] as? String, !c.isEmpty { code = c }
            if let m = obj["message"] as? String { message = m }
        }
        if status == 401 && message.isEmpty {
            message = "登录状态已失效，请在设置中重新授权登录"
        }
        if message.isEmpty {
            message = "请求失败（HTTP \(status)）"
        }
        return .api(status: status, code: code, message: message)
    }
}

/// 文件夹打包失败原因：每一种都显式阻断并告诉用户哪里出了问题，绝不静默丢文件。
public enum PackagingFailure: Equatable, Sendable {
    case notADirectory(String)
    case rootIsSymlink(String)
    case changedDuringPacking(String)
    case emptyFolder(String)
    case symlinkEscape(String)
    case symlinkNotAllowed(String)
    case unsafeEntryName(String)
    case unreadable([String])
    case unsupportedFileType(String)
    case tooManyFiles(limit: Int)
    case tooDeep(limit: Int)
    case tooLarge(limitBytes: Int64, actualBytes: Int64)
    case archiveTooLarge(limitBytes: Int64, actualBytes: Int64)
    case writeFailed(String)

    public var message: String {
        switch self {
        case let .notADirectory(p):
            return "「\(p)」不是文件夹"
        case let .rootIsSymlink(p):
            return "已阻止：「\(p)」是符号链接，不会跟随它去打包其他位置的内容，请直接选择真实的文件夹"
        case let .changedDuringPacking(p):
            return "已停止打包：「\(p)」在打包过程中被修改、替换或移动，请确认文件夹内容稳定后重试"
        case let .emptyFolder(name):
            return "文件夹「\(name)」里没有可发送的文件"
        case let .symlinkEscape(p):
            return "已阻止：「\(p)」是指向文件夹外部的符号链接，为防止泄露其他文件，本次不打包"
        case let .symlinkNotAllowed(p):
            return "已阻止：文件夹内含符号链接「\(p)」，为安全起见不会跟随打包，请替换为实际文件后重试"
        case let .unsafeEntryName(p):
            return "已阻止：路径「\(p)」包含不安全的名称（可能导致解压越界），本次不打包"
        case let .unreadable(paths):
            let shown = paths.prefix(5).joined(separator: "、")
            let more = paths.count > 5 ? " 等 \(paths.count) 项" : ""
            return "有文件无法读取（\(shown)\(more)），为避免漏发已停止打包，请检查权限后重试"
        case let .unsupportedFileType(p):
            return "已阻止：「\(p)」不是普通文件（设备、管道或套接字），本次不打包"
        case let .tooManyFiles(limit):
            return "文件夹内文件超过 \(limit) 个，请分批发送或先自行压缩"
        case let .tooDeep(limit):
            return "文件夹层级超过 \(limit) 层，请整理后再发送"
        case let .tooLarge(limit, actual):
            return "文件夹总大小 \(ByteFormat.megabytes(actual)) 超过 \(ByteFormat.megabytes(limit)) 上限，请分批发送"
        case let .archiveTooLarge(limit, actual):
            return "打包后 \(ByteFormat.megabytes(actual)) 超过 \(ByteFormat.megabytes(limit)) 上限，请分批发送"
        case let .writeFailed(m):
            return "打包失败：\(m)"
        }
    }
}

public enum ByteFormat {
    public static func megabytes(_ bytes: Int64) -> String {
        String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
    }

    /// 人类可读大小（B / KB / MB），用于列表展示。
    public static func human(_ bytes: Int64) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1_048_576 { return String(format: "%.1f KB", Double(bytes) / 1024.0) }
        return megabytes(bytes)
    }
}
