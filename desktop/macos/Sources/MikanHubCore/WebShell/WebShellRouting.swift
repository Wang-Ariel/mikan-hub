import Foundation

/// 主窗导航动作（WKNavigationAction）的处置，与 WKNavigationActionPolicy 一一对应；外链额外交给默认浏览器。
public enum WebShellActionVerdict: Equatable, Sendable {
    case allow
    case download
    case cancel
    /// 取消应用内导航，并用 `NSWorkspace.shared.open` 在默认浏览器中打开。
    case openExternally(URL)
    /// 取消应用内导航，改由 Mac 原生「小橘传书」承接（网页版 /drop 会另行登记设备，见 WebShellLaunch.nativeDropPaths）。
    case openNativeDrop
}

/// 主窗导航响应（WKNavigationResponse）的处置。
public enum WebShellResponseVerdict: Equatable, Sendable {
    case allow
    case download
    case cancel
    /// 主文档返回 HTTP 4xx / 5xx：取消并显式提示用户，不把服务端错误页当作正常页面。
    case failHTTP(Int)
}

/// `targetFrame == nil`（target=_blank / window.open）的新窗口请求：绝不新建 WebView。
public enum WebShellNewWindowVerdict: Equatable, Sendable {
    /// 同源：在当前主窗里打开。
    case loadInPlace(URL)
    case openExternally(URL)
    case openNativeDrop
    case ignore
}

/// 主窗导航、响应与新窗口请求的纯逻辑决策（只依赖 Foundation，可单测）。
/// 规则：只有 serverUrl 同源（含同源 blob:）在应用内加载；跨源主框架导航交给默认浏览器；
/// 跨源子框架与其它 scheme 一律拦截，不弹浏览器；`shouldPerformDownload`、附件或无法显示的 MIME 类型走下载。
public enum WebShellRouting {
    private enum SchemeKind {
        case about
        case blob
        case data
        case other
    }

    public static func actionVerdict(url: URL?, isMainFrame: Bool, shouldPerformDownload: Bool, policy: WebNavigationPolicy, nativeDropPaths: [String] = []) -> WebShellActionVerdict {
        guard let url = url else { return .cancel }
        if isNativeDropRoute(url, policy: policy, nativeDropPaths: nativeDropPaths) {
            return .openNativeDrop
        }
        switch schemeKind(of: url) {
        case .about:
            // about:blank 初始页与 about:srcdoc 子框架由页面自身生成，不产生网络请求。
            if isMainFrame {
                return isAboutBlank(url) ? .allow : .cancel
            }
            return .allow
        case .blob:
            guard isSameOriginBlob(url, policy: policy) else { return .cancel }
            return shouldPerformDownload ? .download : .allow
        case .data:
            // 页面用 data: 生成的文件只作为下载处理，不在主窗或子框架中渲染。
            return shouldPerformDownload ? .download : .cancel
        case .other:
            break
        }
        let decision: WebNavigationDecision = policy.decide(url)
        switch decision {
        case .allowInApp:
            return shouldPerformDownload ? .download : .allow
        case .openExternally(let external):
            // 跨源子框架（嵌入内容）既不在应用内加载，也不自动弹出浏览器窗口。
            return isMainFrame ? .openExternally(external) : .cancel
        case .block:
            return .cancel
        }
    }

    public static func responseVerdict(url: URL?, isMainFrame: Bool, canShowMIMEType: Bool, contentDisposition: String?, policy: WebNavigationPolicy, httpStatus: Int? = nil) -> WebShellResponseVerdict {
        guard let url = url else { return .cancel }
        let allowedOrigin: Bool
        switch schemeKind(of: url) {
        case .about:
            allowedOrigin = !isMainFrame || isAboutBlank(url)
        case .blob:
            allowedOrigin = isSameOriginBlob(url, policy: policy)
        case .data:
            allowedOrigin = false
        case .other:
            allowedOrigin = policy.isSameOrigin(url)
        }
        guard allowedOrigin else { return .cancel }
        if isMainFrame, let status = httpStatus, status >= 400 {
            return .failHTTP(status)
        }
        if isAttachment(contentDisposition) || !canShowMIMEType {
            return .download
        }
        return .allow
    }

    public static func newWindowVerdict(url: URL?, policy: WebNavigationPolicy, nativeDropPaths: [String] = []) -> WebShellNewWindowVerdict {
        guard let url = url, !url.absoluteString.isEmpty else { return .ignore }
        if isNativeDropRoute(url, policy: policy, nativeDropPaths: nativeDropPaths) {
            return .openNativeDrop
        }
        switch schemeKind(of: url) {
        case .about, .data:
            return .ignore
        case .blob:
            return isSameOriginBlob(url, policy: policy) ? .loadInPlace(url) : .ignore
        case .other:
            break
        }
        let decision: WebNavigationDecision = policy.decide(url)
        switch decision {
        case .allowInApp:
            return .loadInPlace(url)
        case .openExternally(let external):
            return .openExternally(external)
        case .block:
            return .ignore
        }
    }

    /// `Content-Disposition: attachment; filename=…` 视为下载（大小写、空白不敏感）。
    public static func isAttachment(_ contentDisposition: String?) -> Bool {
        guard let raw = contentDisposition else { return false }
        let parts: [Substring] = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
        guard let first = parts.first else { return false }
        let token: String = first.trimmingCharacters(in: .whitespaces).lowercased()
        return token == "attachment"
    }

    /// 同源且路径（去掉结尾斜杠）恰为 `nativeDropPaths` 之一的地址；查询串与片段不影响判断。
    public static func isNativeDropRoute(_ url: URL, policy: WebNavigationPolicy, nativeDropPaths: [String]) -> Bool {
        guard !nativeDropPaths.isEmpty, policy.isSameOrigin(url) else { return false }
        var path: String = url.path
        while path.count > 1 && path.hasSuffix("/") {
            path.removeLast()
        }
        return nativeDropPaths.contains(path)
    }

    /// 重新加载用的地址：优先用本次失败的地址（仅限同源 http(s)），否则当前页面（仅限同源），否则首次打开的地址。
    public static func retryURL(failingURL: URL?, currentURL: URL?, initialURL: URL, policy: WebNavigationPolicy) -> URL {
        if let failing = failingURL, policy.isSameOrigin(failing) {
            return failing
        }
        if let current = currentURL, policy.isSameOrigin(current) {
            return current
        }
        return initialURL
    }

    private static func schemeKind(of url: URL) -> SchemeKind {
        let scheme: String = (url.scheme ?? "").lowercased()
        switch scheme {
        case "about":
            return .about
        case "blob":
            return .blob
        case "data":
            return .data
        default:
            return .other
        }
    }

    private static func isAboutBlank(_ url: URL) -> Bool {
        url.absoluteString.lowercased() == "about:blank"
    }

    /// `blob:https://host:port/uuid` 的来源是内层 URL；只有内层与 serverUrl 同源才放行。
    private static func isSameOriginBlob(_ url: URL, policy: WebNavigationPolicy) -> Bool {
        let raw: String = url.absoluteString
        guard let colon: String.Index = raw.firstIndex(of: ":") else { return false }
        let innerText: String = String(raw[raw.index(after: colon)...])
        guard let inner = URL(string: innerText) else { return false }
        return policy.isSameOrigin(inner)
    }
}

/// 打开主窗所需的一切：目标地址与要注入的同源会话 Cookie。
public struct WebShellLaunchPlan: Equatable, Sendable {
    public let targetURL: URL
    public let cookies: [WebCookieRecord]

    public init(targetURL: URL, cookies: [WebCookieRecord]) {
        self.targetURL = targetURL
        self.cookies = cookies
    }
}

public enum WebShellLaunch {
    /// 只接受以单个 `/` 开头的站内相对路由，拼到 serverUrl（保留其路径前缀）后必须仍与 serverUrl 同源。
    public static func targetURL(serverUrl: URL, route: String) -> URL? {
        guard route.hasPrefix("/"), !route.hasPrefix("//"), !route.contains("\\") else { return nil }
        guard let policy = WebNavigationPolicy(serverUrl: serverUrl) else { return nil }
        guard let routeParts = URLComponents(string: route) else { return nil }
        guard routeParts.scheme == nil, routeParts.host == nil else { return nil }
        guard var components = URLComponents(url: serverUrl, resolvingAgainstBaseURL: false) else { return nil }
        var basePath: String = components.percentEncodedPath
        while basePath.hasSuffix("/") {
            basePath.removeLast()
        }
        components.percentEncodedPath = basePath + routeParts.percentEncodedPath
        components.percentEncodedQuery = routeParts.percentEncodedQuery
        components.percentEncodedFragment = routeParts.percentEncodedFragment
        guard let url = components.url, policy.isSameOrigin(url) else { return nil }
        return url
    }

    /// 网页版「小橘传书」的路由。它在非持久化存储里会生成并登记一台新的设备、还会把本机当作可选目标，
    /// 所以主窗不加载它，改由菜单栏原生面板承接。网页里的入口写死为根路径 `/drop`，
    /// 因此服务器带路径前缀时同时接管根路径与「前缀 + /drop」。
    public static func nativeDropPaths(serverUrl: URL) -> [String] {
        var base: String = serverUrl.path
        while base.hasSuffix("/") {
            base.removeLast()
        }
        let prefixed: String = base + "/drop"
        return prefixed == "/drop" ? ["/drop"] : ["/drop", prefixed]
    }

    /// 已登录时打开主窗的前置检查：路由合法、会话属于该服务器、且至少有一个可注入的未过期同源 Cookie。
    /// 任何一项不满足都返回明确的失败（由 UI 提示用户选择），绝不带着空会话静默打开登录页。
    public static func prepare(session: StoredSession, serverUrl: URL, route: String, now: Date) -> Result<WebShellLaunchPlan, WebShellFailure> {
        guard let target = targetURL(serverUrl: serverUrl, route: route) else {
            return .failure(.invalidRoute(route))
        }
        guard WebCookieBridge.sessionBelongs(session, to: serverUrl) else {
            return .failure(.sessionInjectionFailed(detail: "已保存的登录属于其他服务器地址"))
        }
        let cookies: [WebCookieRecord] = WebCookieBridge.recordsToInject(session: session, serverUrl: serverUrl, now: now)
        guard !cookies.isEmpty else {
            return .failure(.sessionInjectionFailed(detail: "没有可用于该服务器地址的有效登录 Cookie"))
        }
        return .success(WebShellLaunchPlan(targetURL: target, cookies: cookies))
    }
}
