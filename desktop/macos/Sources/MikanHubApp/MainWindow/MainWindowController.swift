import AppKit
import MikanHubCore
import WebKit

/// 主窗口与 AppDelegate / AppModel 之间的回调。全部在主线程（MainActor）上调用。
@MainActor
protocol MainWindowControllerDelegate: AnyObject {
    /// 窗口即将显示：先切到 `.regular`（Dock 图标出现）再把窗口放到最前。
    func mainWindowControllerWillShow(_ controller: MainWindowController)
    /// 窗口已隐藏（关窗 = 隐藏）：回到 `.accessory` 菜单栏驻留。
    func mainWindowControllerDidHide(_ controller: MainWindowController)
    /// WebView 内续期：写回钥匙串，返回写入后的会话；会话已变化或写入失败时返回 nil。
    func mainWindowController(_ controller: MainWindowController, didRenewCookies cookies: [StoredCookie], basedOn baseline: StoredSession) -> StoredSession?
    /// WebView 内登出（会话 Cookie 全部消失）。
    func mainWindowController(_ controller: MainWindowController, didDetectWebLogoutOf baseline: StoredSession)
}

/// Mikan Hub 主窗口：NSWindow + WKWebView（非持久化数据存储）。
/// 开窗前把菜单栏登录的同源 Cookie 注入 WebView（免二次登录），之后双向同步；
/// 关窗只是隐藏，真正销毁只发生在会话结束（菜单栏登出、授权失效、切换账号）时。
@MainActor
final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    static let windowID: String = "main"
    /// Cookie 变化去抖：WebKit 往往一次响应连续触发多次回调。
    static let cookieSyncDebounceNanoseconds: UInt64 = 800_000_000
    static let defaultRoute: String = "/"

    let serverURL: URL
    private(set) var baseline: StoredSession
    private let navigationPolicy: WebNavigationPolicy
    private let downloadsDirectory: URL
    private weak var delegate: MainWindowControllerDelegate?

    private let window: NSWindow
    private let webView: WKWebView
    private let dataStore: WKWebsiteDataStore
    private var cookieObserver: WebCookieStoreObserver?
    private var cookieSyncTask: Task<Void, Never>?
    private var launchTask: Task<Void, Never>?
    private var initialURL: URL?
    private var isTornDown: Bool = false
    private var sheetQueue: [MainWindowSheet] = []
    private var isPresentingSheet: Bool = false
    private var presentingFailure: WebShellFailurePresentation?
    private var downloads: [ObjectIdentifier: WKDownload] = [:]
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]

    init(session: StoredSession, serverURL: URL, navigationPolicy: WebNavigationPolicy, downloadsDirectory: URL, delegate: MainWindowControllerDelegate) {
        self.serverURL = serverURL
        self.baseline = session
        self.navigationPolicy = navigationPolicy
        self.downloadsDirectory = downloadsDirectory
        self.delegate = delegate

        // 非持久化：Cookie 与缓存只在内存里，不落盘到 WebKit；关窗后仍保留，会话结束时整体清除。
        let store: WKWebsiteDataStore = WKWebsiteDataStore.nonPersistent()
        let configuration: WKWebViewConfiguration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        dataStore = store

        let view: WKWebView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 760), configuration: configuration)
        view.allowsBackForwardNavigationGestures = true
        view.autoresizingMask = [.width, .height]
        webView = view

        let styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        let mainWindow: NSWindow = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1100, height: 760),
            styleMask: styleMask,
            backing: .buffered,
            defer: false
        )
        mainWindow.title = "Mikan Hub"
        mainWindow.isReleasedWhenClosed = false
        mainWindow.tabbingMode = .disallowed
        mainWindow.minSize = NSSize(width: 720, height: 480)
        mainWindow.contentView = view
        mainWindow.center()
        mainWindow.setFrameAutosaveName("MikanHubMainWindow")
        window = mainWindow

        super.init()

        window.delegate = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    var isVisible: Bool { window.isVisible }

    /// 同一场登录、同一服务器才复用现有主窗；否则调用方应先 `tearDown()` 再新建。
    func serves(session: StoredSession, serverURL: URL) -> Bool {
        !isTornDown && self.serverURL == serverURL && StoredSession.sameLogin(baseline, session)
    }

    // MARK: Show / hide / teardown

    /// 打开主窗：首次先注入 Cookie 再加载；之后只把已有窗口放到最前。
    func show() {
        guard !isTornDown else { return }
        if initialURL != nil {
            present()
            return
        }
        guard launchTask == nil else { return }
        launchTask = Task { [weak self] in
            guard let self else { return }
            await self.launch(route: MainWindowController.defaultRoute)
        }
    }

    private func launch(route: String) async {
        let plan: WebShellLaunchPlan
        switch WebShellLaunch.prepare(session: baseline, serverUrl: serverURL, route: route, now: Date()) {
        case .success(let prepared):
            plan = prepared
        case .failure(let failure):
            launchTask = nil
            enqueueFailure(failure, fallbackURL: serverURL)
            return
        }
        let cookieStore: WKHTTPCookieStore = dataStore.httpCookieStore
        for record in plan.cookies {
            guard let cookie: HTTPCookie = WebCookieBridge.httpCookie(for: record) else {
                launchTask = nil
                enqueueFailure(.sessionInjectionFailed(detail: "无法构造登录 Cookie「\(record.name)」"), fallbackURL: plan.targetURL)
                return
            }
            await cookieStore.setCookie(cookie)
        }
        guard !isTornDown else { return }
        let observer: WebCookieStoreObserver = WebCookieStoreObserver { [weak self] in
            self?.scheduleCookieSync()
        }
        cookieStore.add(observer)
        cookieObserver = observer
        initialURL = plan.targetURL
        launchTask = nil
        present()
        webView.load(URLRequest(url: plan.targetURL))
    }

    private func present() {
        guard !isTornDown else { return }
        delegate?.mainWindowControllerWillShow(self)
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
    }

    /// 隐藏并通知回到菜单栏驻留；激活策略对重复事件幂等，所以最小化或已隐藏时也照常通知。
    private func hide() {
        window.orderOut(nil)
        delegate?.mainWindowControllerDidHide(self)
    }

    /// 会话结束：停止同步、取消下载、关闭窗口并清空整个非持久化数据存储。调用后此实例不可再用。
    func tearDown() {
        guard !isTornDown else { return }
        isTornDown = true
        launchTask?.cancel()
        launchTask = nil
        cookieSyncTask?.cancel()
        cookieSyncTask = nil
        if let observer = cookieObserver {
            dataStore.httpCookieStore.remove(observer)
        }
        cookieObserver = nil
        for download in downloads.values {
            download.cancel(nil)
        }
        sheetQueue.removeAll()
        if let sheet = window.attachedSheet {
            window.endSheet(sheet)
        }
        webView.stopLoading()
        hide()
        window.close()
        let store: WKWebsiteDataStore = dataStore
        Task {
            await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: Date.distantPast)
        }
    }

    // MARK: NSWindowDelegate

    /// 关窗 = 隐藏并回到菜单栏驻留，不退出进程、不丢页面状态。
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hide()
        return false
    }

    // MARK: Cookie sync (WebView -> SessionVault)

    private func scheduleCookieSync() {
        guard !isTornDown else { return }
        cookieSyncTask?.cancel()
        cookieSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: MainWindowController.cookieSyncDebounceNanoseconds)
            guard !Task.isCancelled, let self else { return }
            await self.syncCookiesNow()
        }
    }

    private func syncCookiesNow() async {
        guard !isTornDown else { return }
        let cookies: [HTTPCookie] = await dataStore.httpCookieStore.allCookies()
        guard !isTornDown else { return }
        var records: [WebCookieRecord] = []
        for cookie in cookies {
            records.append(WebCookieBridge.record(from: cookie))
        }
        let decision: WebCookieSyncDecision = WebCookieBridge.reconcile(session: baseline, webCookies: records, serverUrl: serverURL, now: Date())
        switch decision {
        case .unchanged:
            return
        case .renewed(let renewedCookies):
            if let renewed = delegate?.mainWindowController(self, didRenewCookies: renewedCookies, basedOn: baseline) {
                baseline = renewed
            }
        case .loggedOut:
            delegate?.mainWindowController(self, didDetectWebLogoutOf: baseline)
        }
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let targetFrame: WKFrameInfo? = navigationAction.targetFrame
        // targetFrame == nil 是新窗口请求：按主框架处理，同源放行后由 createWebViewWith 在当前窗口加载。
        let isMainFrame: Bool = targetFrame?.isMainFrame ?? true
        let verdict: WebShellActionVerdict = WebShellRouting.actionVerdict(
            url: navigationAction.request.url,
            isMainFrame: isMainFrame,
            shouldPerformDownload: navigationAction.shouldPerformDownload,
            policy: navigationPolicy
        )
        switch verdict {
        case .allow:
            decisionHandler(.allow)
        case .download:
            decisionHandler(.download)
        case .cancel:
            decisionHandler(.cancel)
        case .openExternally(let url):
            decisionHandler(.cancel)
            openExternally(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        let response: URLResponse = navigationResponse.response
        let httpResponse: HTTPURLResponse? = response as? HTTPURLResponse
        let disposition: String? = httpResponse?.value(forHTTPHeaderField: "Content-Disposition")
        let verdict: WebShellResponseVerdict = WebShellRouting.responseVerdict(
            url: response.url,
            isMainFrame: navigationResponse.isForMainFrame,
            canShowMIMEType: navigationResponse.canShowMIMEType,
            contentDisposition: disposition,
            policy: navigationPolicy
        )
        switch verdict {
        case .allow:
            decisionHandler(.allow)
        case .download:
            decisionHandler(.download)
        case .cancel:
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        adopt(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        adopt(download)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        reportLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        reportLoadFailure(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        enqueueFailure(.webContentProcessTerminated, fallbackURL: currentSameOriginURL())
    }

    private func reportLoadFailure(_ error: Error) {
        let nsError: NSError = error as NSError
        let failure: WebShellFailure = .loadFailed(code: nsError.code, domain: nsError.domain, description: nsError.localizedDescription)
        enqueueFailure(failure, fallbackURL: currentSameOriginURL())
    }

    /// 重试 / 外部打开用的地址：当前页面（仅限同源），否则回到首次打开的地址。
    private func currentSameOriginURL() -> URL {
        if let current = webView.url, navigationPolicy.isSameOrigin(current) {
            return current
        }
        return initialURL ?? serverURL
    }

    // MARK: WKUIDelegate

    /// target=_blank / window.open：绝不创建新的 WebView，按同一套同源策略处理。
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        let verdict: WebShellNewWindowVerdict = WebShellRouting.newWindowVerdict(url: navigationAction.request.url, policy: navigationPolicy)
        switch verdict {
        case .loadInPlace:
            webView.load(navigationAction.request)
        case .openExternally(let url):
            openExternally(url)
        case .ignore:
            break
        }
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        let panel: NSOpenPanel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        panel.prompt = "选择"
        panel.beginSheetModal(for: window) { response in
            if response == .OK {
                completionHandler(panel.urls)
            } else {
                completionHandler(nil)
            }
        }
    }

    // MARK: Downloads (WKDownloadDelegate)

    private func adopt(_ download: WKDownload) {
        download.delegate = self
        downloads[ObjectIdentifier(download)] = download
    }

    private func forget(_ download: WKDownload) -> URL? {
        let key: ObjectIdentifier = ObjectIdentifier(download)
        downloads[key] = nil
        return downloadDestinations.removeValue(forKey: key)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        guard !isTornDown else {
            _ = forget(download)
            completionHandler(nil)
            return
        }
        let directory: URL = downloadsDirectory
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let planner: WebShellDownloadPlanner = WebShellDownloadPlanner(downloadsDirectory: directory) { candidate in
                FileManager.default.fileExists(atPath: candidate.path)
            }
            let destination: URL = try planner.destination(forSuggestedName: suggestedFilename)
            downloadDestinations[ObjectIdentifier(download)] = destination
            completionHandler(destination)
        } catch {
            _ = forget(download)
            completionHandler(nil)
            let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            enqueueNotice(title: "无法保存下载的文件", message: "「\(suggestedFilename)」没有下载：\(reason)", revealURL: nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let destination = forget(download), !isTornDown else { return }
        let folder: String = destination.deletingLastPathComponent().lastPathComponent
        enqueueNotice(title: "下载完成", message: "已保存到「\(folder)」：\(destination.lastPathComponent)", revealURL: destination)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let destination: URL? = forget(download)
        var cleanupNote: String = ""
        if let partial = destination, FileManager.default.fileExists(atPath: partial.path) {
            do {
                try FileManager.default.removeItem(at: partial)
            } catch {
                cleanupNote = "\n未能删除不完整的文件（\(error.localizedDescription)），请手动删除：\(partial.lastPathComponent)"
            }
        }
        guard !isTornDown else { return }
        let nsError: NSError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled && cleanupNote.isEmpty {
            return
        }
        let name: String = destination?.lastPathComponent ?? "文件"
        enqueueNotice(title: "下载失败", message: "「\(name)」没有下载完成：\(nsError.localizedDescription)\(cleanupNote)", revealURL: nil)
    }

    // MARK: External links

    private func openExternally(_ url: URL) {
        if !NSWorkspace.shared.open(url) {
            enqueueNotice(title: "无法打开链接", message: "没有找到可以打开这个链接的应用：\(url.absoluteString)", revealURL: nil)
        }
    }

    // MARK: Sheets (explicit failures & notices, one at a time)

    private func enqueueFailure(_ failure: WebShellFailure, fallbackURL: URL) {
        guard !isTornDown else { return }
        guard let presentation = WebShellAvailability.presentation(for: failure, serverURL: fallbackURL) else { return }
        // 同一个失败已在排队或正在显示时不重复堆叠。
        let alreadyQueued: Bool = sheetQueue.contains { $0.failurePresentation == presentation }
        guard !alreadyQueued, presentingFailure != presentation else { return }
        sheetQueue.append(.failure(presentation))
        presentNextSheet()
    }

    private func enqueueNotice(title: String, message: String, revealURL: URL?) {
        guard !isTornDown else { return }
        sheetQueue.append(.notice(title: title, message: message, revealURL: revealURL))
        presentNextSheet()
    }

    private func presentNextSheet() {
        guard !isTornDown, !isPresentingSheet, !sheetQueue.isEmpty else { return }
        let next: MainWindowSheet = sheetQueue.removeFirst()
        isPresentingSheet = true
        // 需要用户选择的提示一定要看得见：窗口隐藏时先显示窗口。
        present()
        let alert: NSAlert = NSAlert()
        switch next {
        case .failure(let presentation):
            presentingFailure = presentation
            alert.alertStyle = .warning
            alert.messageText = presentation.title
            alert.informativeText = presentation.message
            for action in presentation.actions {
                alert.addButton(withTitle: action.title)
            }
            alert.beginSheetModal(for: window) { [weak self] response in
                let index: Int = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
                self?.sheetDidEnd(performing: presentation.action(forButtonIndex: index))
            }
        case .notice(let title, let message, let revealURL):
            alert.alertStyle = .informational
            alert.messageText = title
            alert.informativeText = message
            if revealURL != nil {
                alert.addButton(withTitle: "在 Finder 中显示")
            }
            alert.addButton(withTitle: "好")
            alert.beginSheetModal(for: window) { [weak self] response in
                if let url = revealURL, response == .alertFirstButtonReturn {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
                self?.sheetDidEnd(performing: nil)
            }
        }
    }

    private func sheetDidEnd(performing action: WebShellFallbackAction?) {
        isPresentingSheet = false
        presentingFailure = nil
        if let action = action {
            perform(action)
        }
        presentNextSheet()
    }

    private func perform(_ action: WebShellFallbackAction) {
        guard !isTornDown else { return }
        switch action {
        case .openInDefaultBrowser(let url):
            openExternally(url)
        case .retry:
            if initialURL == nil {
                show()
            } else {
                webView.load(URLRequest(url: currentSameOriginURL()))
            }
        case .dismiss:
            break
        }
    }
}

/// 主窗口里排队显示的提示。
private enum MainWindowSheet {
    case failure(WebShellFailurePresentation)
    case notice(title: String, message: String, revealURL: URL?)

    var failurePresentation: WebShellFailurePresentation? {
        if case .failure(let presentation) = self {
            return presentation
        }
        return nil
    }
}

/// WKHTTPCookieStoreObserver 单独成类，只把变化通知转给主窗（由主窗去抖后再读取 Cookie）。
/// SDK 中该协议与 WKHTTPCookieStore 均为 @MainActor，这里与之一致，回调在主线程同步执行。
/// WKHTTPCookieStore 对观察者是弱引用，由 MainWindowController 持有并在 tearDown 时移除。
@MainActor
final class WebCookieStoreObserver: NSObject, WKHTTPCookieStoreObserver {
    private let onChange: @MainActor () -> Void

    init(onChange: @escaping @MainActor () -> Void) {
        self.onChange = onChange
        super.init()
    }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        onChange()
    }
}
