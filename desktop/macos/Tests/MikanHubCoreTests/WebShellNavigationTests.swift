import XCTest
@testable import MikanHubCore

final class WebShellNavigationTests: XCTestCase {
    private func policy(_ raw: String) -> WebNavigationPolicy {
        guard let url = URL(string: raw), let p = WebNavigationPolicy(serverUrl: url) else {
            XCTFail("invalid server url \(raw)")
            return WebNavigationPolicy(serverUrl: URL(string: "https://mikanhub.local")!)!
        }
        return p
    }

    func testSameOriginAllowedWithDefaultPortAndCase() {
        let p: WebNavigationPolicy = policy("https://mikanhub.local")
        XCTAssertEqual(p.decide(URL(string: "https://mikanhub.local/inbox")!), .allowInApp)
        XCTAssertEqual(p.decide(URL(string: "HTTPS://MikanHub.Local:443/a")!), .allowInApp)
    }

    /// 尾点主机是不同的 Web 源（WebKit 各自保存 Cookie 与存储），必须按跨源处理。
    func testTrailingDotHostIsADifferentOrigin() {
        let p: WebNavigationPolicy = policy("https://mikanhub.local")
        let dotted: URL = URL(string: "https://mikanhub.local./a")!
        XCTAssertEqual(p.decide(dotted), .openExternally(dotted))
        XCTAssertFalse(p.isSameOrigin(dotted))
        let reverse: WebNavigationPolicy = policy("https://mikanhub.local.")
        XCTAssertEqual(reverse.decide(URL(string: "https://mikanhub.local/a")!), .openExternally(URL(string: "https://mikanhub.local/a")!))
    }

    func testDifferentPortSchemeOrHostOpensExternally() {
        let p: WebNavigationPolicy = policy("https://mikanhub.local")
        let other: URL = URL(string: "https://example.com/page")!
        XCTAssertEqual(p.decide(other), .openExternally(other))
        let http: URL = URL(string: "http://mikanhub.local/")!
        XCTAssertEqual(p.decide(http), .openExternally(http))
        let port: URL = URL(string: "https://mikanhub.local:8443/")!
        XCTAssertEqual(p.decide(port), .openExternally(port))
        let sub: URL = URL(string: "https://evil.mikanhub.local/")!
        XCTAssertEqual(p.decide(sub), .openExternally(sub))
    }

    func testNonHttpSchemesBlockedExceptAboutBlank() {
        let p: WebNavigationPolicy = policy("http://mikanhub.local:8080")
        XCTAssertEqual(p.decide(URL(string: "about:blank")!), .allowInApp)
        XCTAssertEqual(p.decide(URL(string: "file:///etc/hosts")!), .block)
        XCTAssertEqual(p.decide(URL(string: "javascript:alert(1)")!), .block)
        XCTAssertEqual(p.decide(URL(string: "mailto:a@example.com")!), .block)
        XCTAssertEqual(p.decide(URL(string: "about:srcdoc")!), .block)
    }

    func testUserInfoIsBlocked() {
        let p: WebNavigationPolicy = policy("https://mikanhub.local")
        XCTAssertEqual(p.decide(URL(string: "https://user:pw@mikanhub.local/")!), .block)
        XCTAssertEqual(p.decide(URL(string: "https://mikanhub.local@example.com/")!), .block)
        XCTAssertFalse(p.isSameOrigin(URL(string: "https://user@mikanhub.local/")!))
    }

    func testInvalidServerUrlRejected() {
        XCTAssertNil(WebNavigationPolicy(serverUrl: URL(string: "ftp://mikanhub.local")!))
        XCTAssertNil(WebNavigationPolicy(serverUrl: URL(string: "about:blank")!))
    }
}
