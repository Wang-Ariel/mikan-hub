import Foundation

/// 同源三元组（scheme / host / port），按 WebKit 的 Web 源语义：scheme 与 host 不区分大小写，
/// 默认端口（http 80 / https 443）归一；主机尾点保留——`mikanhub.local.` 与 `mikanhub.local` 是不同的源
/// （Cookie、存储都各自独立），不得合并。
public struct WebOrigin: Equatable, Hashable, Sendable {
    public let scheme: String
    public let host: String
    public let port: Int

    public init?(url: URL) {
        guard let rawScheme = url.scheme?.lowercased() else { return nil }
        guard rawScheme == "http" || rawScheme == "https" else { return nil }
        guard let rawHost = url.host?.lowercased() else { return nil }
        let host: String = rawHost
        guard !host.isEmpty, host != "." else { return nil }
        let defaultPort: Int = rawScheme == "https" ? 443 : 80
        self.scheme = rawScheme
        self.host = host
        self.port = url.port ?? defaultPort
    }
}

public enum WebNavigationDecision: Equatable, Sendable {
    case allowInApp
    case openExternally(URL)
    case block
}

/// 主窗导航守卫：只放行 serverUrl 同源；跨源 http(s) 交给默认浏览器；其它 scheme 一律拦截（about:blank 初始页除外）。
public struct WebNavigationPolicy: Equatable, Sendable {
    public let origin: WebOrigin

    public init?(serverUrl: URL) {
        guard let origin = WebOrigin(url: serverUrl) else { return nil }
        self.origin = origin
    }

    public func decide(_ url: URL) -> WebNavigationDecision {
        if url.absoluteString.lowercased() == "about:blank" { return .allowInApp }
        guard let target = WebOrigin(url: url) else { return .block }
        // 带 userinfo 的地址常用于钓鱼伪装，既不在应用内打开也不外抛。
        if url.user != nil || url.password != nil { return .block }
        if target == origin { return .allowInApp }
        return .openExternally(url)
    }

    public func isSameOrigin(_ url: URL) -> Bool {
        guard url.user == nil, url.password == nil, let target = WebOrigin(url: url) else { return false }
        return target == origin
    }
}
