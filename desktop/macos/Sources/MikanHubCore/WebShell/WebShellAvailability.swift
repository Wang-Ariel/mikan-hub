import Foundation

/// Failures of the embedded web shell. Each one is surfaced to the user explicitly;
/// the shell never falls back to the default browser on its own.
public enum WebShellFailure: Error, Sendable, Equatable {
    case webKitUnavailable(detail: String)
    case loadFailed(code: Int, domain: String, description: String)
    case webContentProcessTerminated
    /// 菜单栏的登录无法带入主窗（会话不属于该服务器、没有可注入的 Cookie 或 Cookie 构造失败）。
    case sessionInjectionFailed(detail: String)
    /// 请求的站内路由不合法或不在 serverUrl 同源范围内。
    case invalidRoute(String)
}

/// Actions the user may choose from. Nothing is executed until the user picks one.
public enum WebShellFallbackAction: Sendable, Equatable {
    case openInDefaultBrowser(URL)
    case retry
    case dismiss

    /// 提示框按钮文案（极简中文）。
    public var title: String {
        switch self {
        case .openInDefaultBrowser:
            return "在默认浏览器中打开"
        case .retry:
            return "重新加载"
        case .dismiss:
            return "关闭"
        }
    }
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

    /// 提示框按钮按 `actions` 顺序排列：第 index 个按钮（从 0 起）对应的动作；越界返回 nil（视为未选择，不执行任何动作）。
    public func action(forButtonIndex index: Int) -> WebShellFallbackAction? {
        guard index >= 0, index < actions.count else { return nil }
        return actions[index]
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
        case .sessionInjectionFailed(let detail):
            return WebShellFailurePresentation(
                title: "无法带入登录状态",
                message: "主窗口没能沿用菜单栏的登录（\(detail)）。可以重试，或在默认浏览器中打开 Mikan Hub。",
                actions: [.retry, fallback, .dismiss]
            )
        case .invalidRoute(let route):
            return WebShellFailurePresentation(
                title: "无法打开该页面",
                message: "页面地址「\(route)」无效，或不属于当前 Mikan Hub 服务器。",
                actions: [fallback, .dismiss]
            )
        }
    }
}
