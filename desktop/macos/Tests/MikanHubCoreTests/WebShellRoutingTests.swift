import XCTest
@testable import MikanHubCore

final class WebShellRoutingTests: XCTestCase {
    private let server: URL = URL(string: "https://mikanhub.local")!
    private let now: Date = Date(timeIntervalSince1970: 1_800_000_000)

    private func policy() throws -> WebNavigationPolicy {
        try XCTUnwrap(WebNavigationPolicy(serverUrl: server))
    }

    private func url(_ raw: String) throws -> URL {
        try XCTUnwrap(URL(string: raw))
    }

    // MARK: Navigation actions

    func testSameOriginMainFrameAllowedAndDownloadHonored() throws {
        let p: WebNavigationPolicy = try policy()
        let page: URL = try url("https://mikanhub.local/family")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: page, isMainFrame: true, shouldPerformDownload: false, policy: p), .allow)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: page, isMainFrame: true, shouldPerformDownload: true, policy: p), .download)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: page, isMainFrame: false, shouldPerformDownload: false, policy: p), .allow)
    }

    func testCrossOriginMainFrameOpensExternallyButSubframeIsCancelled() throws {
        let p: WebNavigationPolicy = try policy()
        let external: URL = try url("https://example.com/docs")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: external, isMainFrame: true, shouldPerformDownload: false, policy: p), .openExternally(external))
        XCTAssertEqual(WebShellRouting.actionVerdict(url: external, isMainFrame: true, shouldPerformDownload: true, policy: p), .openExternally(external))
        XCTAssertEqual(WebShellRouting.actionVerdict(url: external, isMainFrame: false, shouldPerformDownload: false, policy: p), .cancel)
    }

    func testOtherSchemesAndMissingURLAreCancelled() throws {
        let p: WebNavigationPolicy = try policy()
        XCTAssertEqual(WebShellRouting.actionVerdict(url: nil, isMainFrame: true, shouldPerformDownload: false, policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("file:///etc/hosts"), isMainFrame: true, shouldPerformDownload: false, policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("javascript:alert(1)"), isMainFrame: true, shouldPerformDownload: false, policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("https://user:pw@mikanhub.local/"), isMainFrame: true, shouldPerformDownload: false, policy: p), .cancel)
    }

    func testAboutBlobAndDataHandling() throws {
        let p: WebNavigationPolicy = try policy()
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("about:blank"), isMainFrame: true, shouldPerformDownload: false, policy: p), .allow)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("about:srcdoc"), isMainFrame: false, shouldPerformDownload: false, policy: p), .allow)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("about:srcdoc"), isMainFrame: true, shouldPerformDownload: false, policy: p), .cancel)

        let ownBlob: URL = try url("blob:https://mikanhub.local/4f1c2d3e")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: ownBlob, isMainFrame: true, shouldPerformDownload: true, policy: p), .download)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: ownBlob, isMainFrame: false, shouldPerformDownload: false, policy: p), .allow)
        let foreignBlob: URL = try url("blob:https://example.com/4f1c2d3e")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: foreignBlob, isMainFrame: true, shouldPerformDownload: true, policy: p), .cancel)

        let dataURL: URL = try url("data:text/plain;base64,aGk=")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: dataURL, isMainFrame: true, shouldPerformDownload: true, policy: p), .download)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: dataURL, isMainFrame: true, shouldPerformDownload: false, policy: p), .cancel)
    }

    func testTrailingDotHostIsCrossOriginForActionsResponsesAndNewWindows() throws {
        let p: WebNavigationPolicy = try policy()
        let dotted: URL = try url("https://mikanhub.local./family")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: dotted, isMainFrame: true, shouldPerformDownload: false, policy: p), .openExternally(dotted))
        XCTAssertEqual(WebShellRouting.actionVerdict(url: dotted, isMainFrame: false, shouldPerformDownload: false, policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: dotted, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: dotted, policy: p), .openExternally(dotted))
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("blob:https://mikanhub.local./abc"), isMainFrame: true, shouldPerformDownload: true, policy: p), .cancel)
    }

    // MARK: Native /drop takeover (review M05, R2-04)

    func testWebDropRouteIsTakenOverNatively() throws {
        let p: WebNavigationPolicy = try policy()
        let dropPaths: [String] = WebShellLaunch.nativeDropPaths(serverUrl: server)
        XCTAssertEqual(dropPaths, ["/drop"])
        for raw in ["https://mikanhub.local/drop", "https://mikanhub.local/drop/", "https://mikanhub.local/drop?from=settings#x"] {
            let target: URL = try url(raw)
            XCTAssertEqual(WebShellRouting.actionVerdict(url: target, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .openNativeDrop, raw)
            XCTAssertEqual(WebShellRouting.newWindowVerdict(url: target, policy: p, nativeDropPaths: dropPaths), .openNativeDrop, raw)
        }
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("https://mikanhub.local/drop"), isMainFrame: false, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .openNativeDrop)
    }

    func testOnlyTheExactSameOriginDropPageIsTakenOver() throws {
        let p: WebNavigationPolicy = try policy()
        let dropPaths: [String] = WebShellLaunch.nativeDropPaths(serverUrl: server)
        let manifest: URL = try url("https://mikanhub.local/drop/manifest.webmanifest")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: manifest, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .allow)
        let api: URL = try url("https://mikanhub.local/api/drop/devices")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: api, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .allow)
        let droplet: URL = try url("https://mikanhub.local/droplet")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: droplet, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .allow)
        let foreign: URL = try url("https://example.com/drop")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: foreign, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .openExternally(foreign))
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: foreign, policy: p, nativeDropPaths: dropPaths), .openExternally(foreign))
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("https://mikanhub.local/drop"), isMainFrame: true, shouldPerformDownload: false, policy: p), .allow, "未提供 nativeDropPaths 时不接管")
    }

    /// 网页设置页的入口是根相对链接 `<a href="/drop" target="_blank">`：服务器带路径前缀时，根路径与前缀路径都要接管。
    func testDropIsTakenOverAtRootAndUnderServerPathPrefix() throws {
        let prefixed: URL = try url("https://example.com/hub/")
        let p: WebNavigationPolicy = try XCTUnwrap(WebNavigationPolicy(serverUrl: prefixed))
        let dropPaths: [String] = WebShellLaunch.nativeDropPaths(serverUrl: prefixed)
        XCTAssertEqual(dropPaths, ["/drop", "/hub/drop"])
        // 页面 https://example.com/hub/ 里的 href="/drop" 解析后的真实地址。
        let linkTarget: URL = try XCTUnwrap(URL(string: "/drop", relativeTo: try url("https://example.com/hub/"))?.absoluteURL)
        XCTAssertEqual(linkTarget.absoluteString, "https://example.com/drop")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: linkTarget, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .openNativeDrop)
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: linkTarget, policy: p, nativeDropPaths: dropPaths), .openNativeDrop)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("https://example.com/hub/drop"), isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .openNativeDrop)
        XCTAssertEqual(WebShellRouting.actionVerdict(url: try url("https://example.com/hub/api/drop/items"), isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .allow)
        let foreign: URL = try url("https://example.org/drop")
        XCTAssertEqual(WebShellRouting.actionVerdict(url: foreign, isMainFrame: true, shouldPerformDownload: false, policy: p, nativeDropPaths: dropPaths), .openExternally(foreign))
    }

    // MARK: Retry target (review R2-06)

    func testRetryUsesTheFailedSameOriginPage() throws {
        let p: WebNavigationPolicy = try policy()
        let initial: URL = try url("https://mikanhub.local/")
        let pageA: URL = try url("https://mikanhub.local/family")
        let pageB: URL = try url("https://mikanhub.local/store?tab=apps")
        // 从 A 导航到 B，B 返回 503：webView.url 仍是 A，重新加载应回到 B。
        XCTAssertEqual(WebShellRouting.retryURL(failingURL: pageB, currentURL: pageA, initialURL: initial, policy: p), pageB)
        XCTAssertEqual(WebShellRouting.retryURL(failingURL: nil, currentURL: pageA, initialURL: initial, policy: p), pageA)
        XCTAssertEqual(WebShellRouting.retryURL(failingURL: try url("https://example.com/x"), currentURL: pageA, initialURL: initial, policy: p), pageA)
        XCTAssertEqual(WebShellRouting.retryURL(failingURL: nil, currentURL: try url("about:blank"), initialURL: initial, policy: p), initial)
        XCTAssertEqual(WebShellRouting.retryURL(failingURL: nil, currentURL: nil, initialURL: initial, policy: p), initial)
    }

    // MARK: Main document HTTP errors (review M06)

    func testMainFrameHTTPErrorsFailExplicitly() throws {
        let p: WebNavigationPolicy = try policy()
        let page: URL = try url("https://mikanhub.local/")
        XCTAssertEqual(WebShellRouting.responseVerdict(url: page, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p, httpStatus: 503), .failHTTP(503))
        XCTAssertEqual(WebShellRouting.responseVerdict(url: page, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p, httpStatus: 404), .failHTTP(404))
        XCTAssertEqual(WebShellRouting.responseVerdict(url: page, isMainFrame: true, canShowMIMEType: true, contentDisposition: "attachment", policy: p, httpStatus: 500), .failHTTP(500))
        XCTAssertEqual(WebShellRouting.responseVerdict(url: page, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p, httpStatus: 200), .allow)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: page, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p, httpStatus: 304), .allow)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: page, isMainFrame: false, canShowMIMEType: true, contentDisposition: nil, policy: p, httpStatus: 503), .allow, "子框架错误由页面自身处理")
        XCTAssertEqual(WebShellRouting.responseVerdict(url: try url("https://example.com/"), isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p, httpStatus: 503), .cancel)
    }

    // MARK: Navigation responses

    func testResponseDownloadsAttachmentsAndUndisplayableTypes() throws {
        let p: WebNavigationPolicy = try policy()
        let file: URL = try url("https://mikanhub.local/api/drop/items/0123/file?download=1")
        XCTAssertEqual(WebShellRouting.responseVerdict(url: file, isMainFrame: true, canShowMIMEType: true, contentDisposition: "attachment; filename=\"a.pdf\"", policy: p), .download)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: file, isMainFrame: true, canShowMIMEType: false, contentDisposition: nil, policy: p), .download)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: file, isMainFrame: false, canShowMIMEType: true, contentDisposition: " Attachment ", policy: p), .download)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: file, isMainFrame: true, canShowMIMEType: true, contentDisposition: "inline; filename=a.pdf", policy: p), .allow)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: file, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p), .allow)
    }

    func testResponseFromOtherOriginIsCancelled() throws {
        let p: WebNavigationPolicy = try policy()
        XCTAssertEqual(WebShellRouting.responseVerdict(url: try url("https://example.com/x.zip"), isMainFrame: true, canShowMIMEType: false, contentDisposition: "attachment", policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: nil, isMainFrame: true, canShowMIMEType: true, contentDisposition: nil, policy: p), .cancel)
        XCTAssertEqual(WebShellRouting.responseVerdict(url: try url("data:text/html,hi"), isMainFrame: false, canShowMIMEType: true, contentDisposition: nil, policy: p), .cancel)
    }

    func testAttachmentDetection() {
        XCTAssertTrue(WebShellRouting.isAttachment("attachment"))
        XCTAssertTrue(WebShellRouting.isAttachment("ATTACHMENT; filename*=UTF-8''%E6%96%87.txt"))
        XCTAssertFalse(WebShellRouting.isAttachment("inline"))
        XCTAssertFalse(WebShellRouting.isAttachment("attachments"))
        XCTAssertFalse(WebShellRouting.isAttachment(""))
        XCTAssertFalse(WebShellRouting.isAttachment(nil))
    }

    // MARK: New window requests (targetFrame == nil)

    func testNewWindowRequestsNeverCreateWebViews() throws {
        let p: WebNavigationPolicy = try policy()
        let own: URL = try url("https://mikanhub.local/store")
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: own, policy: p), .loadInPlace(own))
        let external: URL = try url("https://example.com/")
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: external, policy: p), .openExternally(external))
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: try url("about:blank"), policy: p), .ignore)
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: try url("mailto:someone@example.com"), policy: p), .ignore)
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: nil, policy: p), .ignore)
        let ownBlob: URL = try url("blob:https://mikanhub.local/abc")
        XCTAssertEqual(WebShellRouting.newWindowVerdict(url: ownBlob, policy: p), .loadInPlace(ownBlob))
    }

    // MARK: Launch

    func testTargetURLJoinsRouteUnderServerPath() throws {
        XCTAssertEqual(WebShellLaunch.targetURL(serverUrl: server, route: "/"), try url("https://mikanhub.local/"))
        let prefixed: URL = try url("https://example.com/hub")
        XCTAssertEqual(WebShellLaunch.targetURL(serverUrl: prefixed, route: "/family?tab=drop#top"), try url("https://example.com/hub/family?tab=drop#top"))
        XCTAssertEqual(WebShellLaunch.targetURL(serverUrl: try url("https://example.com/hub/"), route: "/"), try url("https://example.com/hub/"))
    }

    func testTargetURLRejectsNonRelativeRoutes() {
        XCTAssertNil(WebShellLaunch.targetURL(serverUrl: server, route: "family"))
        XCTAssertNil(WebShellLaunch.targetURL(serverUrl: server, route: "//example.com/"))
        XCTAssertNil(WebShellLaunch.targetURL(serverUrl: server, route: "https://example.com/"))
        XCTAssertNil(WebShellLaunch.targetURL(serverUrl: server, route: "/\\example.com"))
        XCTAssertNil(WebShellLaunch.targetURL(serverUrl: server, route: ""))
    }

    func testPrepareInjectsOnlySameOriginSessionCookies() throws {
        let access: StoredCookie = StoredCookie(name: "access_token", value: "a", domain: "mikanhub.local", expiresAt: now.addingTimeInterval(600), secure: true)
        let foreign: StoredCookie = StoredCookie(name: "tracker", value: "t", domain: "example.com")
        let session: StoredSession = StoredSession(serverUrl: "https://mikanhub.local", cookies: [access, foreign], userId: "u1")
        let result: Result<WebShellLaunchPlan, WebShellFailure> = WebShellLaunch.prepare(session: session, serverUrl: server, route: "/", now: now)
        let plan: WebShellLaunchPlan = try result.get()
        XCTAssertEqual(plan.targetURL, try url("https://mikanhub.local/"))
        XCTAssertEqual(plan.cookies.map { $0.name }, ["access_token"])
    }

    func testPrepareFailsExplicitlyInsteadOfOpeningLoginPage() {
        let expired: StoredCookie = StoredCookie(name: "access_token", value: "a", domain: "mikanhub.local", expiresAt: now.addingTimeInterval(-1), secure: true)
        let stale: StoredSession = StoredSession(serverUrl: "https://mikanhub.local", cookies: [expired])
        guard case .failure(.sessionInjectionFailed) = WebShellLaunch.prepare(session: stale, serverUrl: server, route: "/", now: now) else {
            return XCTFail("没有可注入的 Cookie 时必须显式失败")
        }
        let other: StoredSession = StoredSession(serverUrl: "https://example.com", cookies: [expired])
        guard case .failure(.sessionInjectionFailed) = WebShellLaunch.prepare(session: other, serverUrl: server, route: "/", now: now) else {
            return XCTFail("会话属于其他服务器时必须显式失败")
        }
        guard case .failure(.invalidRoute("//example.com")) = WebShellLaunch.prepare(session: stale, serverUrl: server, route: "//example.com", now: now) else {
            return XCTFail("非法路由必须显式失败")
        }
    }

    // MARK: Failure presentation

    func testNewFailuresOfferBrowserFallbackAndRequireChoice() throws {
        let injection: WebShellFailurePresentation = try XCTUnwrap(WebShellAvailability.presentation(for: .sessionInjectionFailed(detail: "x"), serverURL: server))
        XCTAssertTrue(injection.requiresUserChoice)
        XCTAssertTrue(injection.actions.contains(.openInDefaultBrowser(server)))
        XCTAssertTrue(injection.message.contains("x"))
        let route: WebShellFailurePresentation = try XCTUnwrap(WebShellAvailability.presentation(for: .invalidRoute("/bad"), serverURL: server))
        XCTAssertEqual(route.actions, [.openInDefaultBrowser(server), .dismiss])
    }

    func testButtonIndexMapsToActionInOrder() throws {
        let presentation: WebShellFailurePresentation = try XCTUnwrap(WebShellAvailability.presentation(for: .webContentProcessTerminated, serverURL: server))
        XCTAssertEqual(presentation.action(forButtonIndex: 0), .retry)
        XCTAssertEqual(presentation.action(forButtonIndex: 1), .openInDefaultBrowser(server))
        XCTAssertEqual(presentation.action(forButtonIndex: 2), .dismiss)
        XCTAssertNil(presentation.action(forButtonIndex: 3))
        XCTAssertNil(presentation.action(forButtonIndex: -1))
    }

    func testFallbackActionTitles() {
        XCTAssertEqual(WebShellFallbackAction.openInDefaultBrowser(server).title, "在默认浏览器中打开")
        XCTAssertEqual(WebShellFallbackAction.retry.title, "重新加载")
        XCTAssertEqual(WebShellFallbackAction.dismiss.title, "关闭")
    }

    func testDownloadErrorsHaveChineseDescriptions() {
        let errors: [WebShellDownloadError] = [.pathTraversal("../a"), .tooManyConflicts("a.txt"), .outsideDownloadsDirectory]
        for error in errors {
            let text: String = error.errorDescription ?? ""
            XCTAssertFalse(text.isEmpty)
            XCTAssertEqual(error.localizedDescription, text)
        }
    }
}
