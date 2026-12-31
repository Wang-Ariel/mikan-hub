import Foundation

/// Failures of the embedded web shell. Each one is surfaced to the user explicitly;
/// the shell never falls back to the default browser on its own.
public enum WebShellFailure: Sendable, Equatable {
    case webKitUnavailable(detail: String)
    case loadFailed(code: Int, domain: String, description: String)
    case webContentProcessTerminated
}

/// Actions the user may choose from. Nothing is executed until the user picks one.
public enum WebShellFallbackAction: Sendable, Equatable {
    case openInDefaultBrowser(URL)
    case retry
    case dismiss
}

public struct WebShellFailurePresentation: Sendable, Equatable {
    public let title: String
    public let message: String
    public let actions: [WebShellFallbackAction]
    /// Always true: the app must wait for an explicit user choice.
    public let requiresUserChoice: Bool

    public init(title: String, message: String, actions: [WebShellFallbackAction]) {
        self.title = title
        self.message = message
        self.actions = actions
        self.requiresUserChoice = true
    }
}

public enum WebShellAvailability {
    /// WebKit's "frame load interrupted by policy change" code.
    public static let webKitPolicyInterruptedCode: Int = 102
    public static let webKitErrorDomain: String = "WebKitErrorDomain"

    /// Cancelled loads (-999) and policy-interrupted loads (WebKit 102, e.g. a link we
    /// opened externally) are expected and must not be shown as errors.
    public static func isIgnorableLoadError(code: Int, domain: String) -> Bool {
        if domain == NSURLErrorDomain && code == NSURLErrorCancelled {
            return true
        }
        if domain == webKitErrorDomain && code == webKitPolicyInterruptedCode {
            return true
        }
        return false
    }

    /// Returns nil only for ignorable load errors; every real failure gets a presentation.
    public static func presentation(for failure: WebShellFailure, serverURL: URL) -> WebShellFailurePresentation? {
        let fallback: WebShellFallbackAction = .openInDefaultBrowser(serverURL)
        switch failure {
        case .webKitUnavailable(let detail):
            return WebShellFailurePresentation(
                title: "无法启动内置网页视图",
                message: "WebKit 初始化失败：\(detail)。可以改为在默认浏览器中打开 Mikan Hub。",
                actions: [fallback, .retry, .dismiss]
            )
        case .loadFailed(let code, let domain, let description):
            if isIgnorableLoadError(code: code, domain: domain) {
                return nil
            }
            return WebShellFailurePresentation(
                title: "页面加载失败",
                message: "加载 Mikan Hub 时出错（\(domain) \(code)）：\(description)",
                actions: [.retry, fallback, .dismiss]
            )
        case .webContentProcessTerminated:
            return WebShellFailurePresentation(
                title: "网页内容进程已退出",
                message: "内置网页的内容进程意外终止。可以重新加载，或在默认浏览器中打开。",
                actions: [.retry, fallback, .dismiss]
            )
        }
    }
}
