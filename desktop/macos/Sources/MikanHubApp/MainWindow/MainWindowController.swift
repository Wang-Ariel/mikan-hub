import AppKit
import MikanHubCore
import WebKit

/// 主窗口 WebView 续期交给 AppModel 处理后的结果。
enum WebRenewalResult {
    /// 已核实是同一账号并写回钥匙串，主窗以此为新的基线。
    case committed(StoredSession)
    /// 会话在处理期间已变化（退出、换账号、已被别处续期），不做任何事。
    case stale
    /// 核实后发现账号已变或已登出：会话已结束，主窗随之关闭。
    case ended
    /// 核验或写入失败：钥匙串保持原样，需要明确告诉用户。
    case failed(String)
}

/// 主窗口与 AppDelegate / AppModel 之间的回调。全部在主线程（MainActor）上调用。
@MainActor
protocol MainWindowControllerDelegate: AnyObject {
    /// 窗口即将显示：先切到 `.regular`（Dock 图标出现）再把窗口放到最前。
    func mainWindowControllerWillShow(_ controller: MainWindowController)
    /// 窗口已隐藏（关窗 = 隐藏）：回到 `.accessory` 菜单栏驻留。
    func mainWindowControllerDidHide(_ controller: MainWindowController)
    /// WebView 内续期：先向服务端核实账号，再写回钥匙串。
    func mainWindowController(_ controller: MainWindowController, didRenewCookies cookies: [StoredCookie], basedOn baseline: StoredSession) async -> WebRenewalResult
    /// WebView 内登出（会话 Cookie 全部消失）。返回 nil 表示菜单栏已同步退出；否则为失败原因。
    func mainWindowController(_ controller: MainWindowController, didDetectWebLogoutOf baseline: StoredSession) -> String?
    /// 网页要打开 /drop：改由菜单栏原生「小橘传书」面板承接。
    func mainWindowControllerDidRequestNativeDrop(_ controller: MainWindowController)
    /// 窗口已被用户关闭（隐藏）时产生了需要用户看到的提示：只在菜单栏提示，不主动重开窗口。
    func mainWindowController(_ controller: MainWindowController, hasPendingNoticeWhileHidden title: String)
}

/// Mikan Hub 主窗口：NSWindow + WKWebView（非持久化数据存储）。
/// 开窗前把菜单栏登录的同源 Cookie 注入 WebView 并读回核验（免二次登录），之后双向同步；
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
    private let nativeDropPath: String
    /// 每次开始下载时读取当前设置（在途下载保持开始时的目录）。
    private let downloadsDirectory: @MainActor () -> URL
    private weak var delegate: MainWindowControllerDelegate?

    private let window: NSWindow
    private let webView: WKWebView
    private let dataStore: WKWebsiteDataStore
    private var cookieObserver: WebCookieStoreObserver?
    private var cookieSyncTask: Task<Void, Never>?
    private var syncSequencer: WebCookieSyncSequencer = WebCookieSyncSequencer()
    private var lastRejectedCookieReason: String?
    private var launchTask: Task<Void, Never>?
    private var initialURL: URL?
    private var isTornDown: Bool = false
    /// 用户关闭（隐藏）了窗口：之后的提示排队等待，不主动重开窗口、不切回 Dock。
    private var isHiddenByUser: Bool = false
    private var sheetQueue: [MainWindowSheet] = []
    private var isPresentingSheet: Bool = false
    private var presentingFailure: WebShellFailurePresentation?
    private var downloads: [ObjectIdentifier: WKDownload] = [:]
    private var downloadStagings: [ObjectIdentifier: WebShellDownloadStaging] = [:]

    init(session: StoredSession, serverURL: URL, navigationPolicy: WebNavigationPolicy, downloadsDirectory: @escaping @MainActor () -> URL, delegate: MainWindowControllerDelegate) {
        self.serverURL = serverURL
        self.baseline = session
        self.navigationPolicy = navigationPolicy
        self.nativeDropPath = WebShellLaunch.nativeDropPath(serverUrl: serverURL)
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

    /// 同一场登录、同一服务器才复用现有主窗；否则调用方应先 `tearDown()` 再新建。
    func serves(session: StoredSession, serverURL: URL) -> Bool {
        !isTornDown && self.serverURL == serverURL && StoredSession.sameLogin(baseline, session)
    }

    // MARK: Show / hide / teardown

    /// 用户要求打开主窗：首次先注入并核验 Cookie 再加载；之后把已有窗口放到最前并展示排队中的提示。
    func show() {
        guard !isTornDown else { return }
        isHiddenByUser = false
        if initialURL != nil {
            present()
            presentNextSheet()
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
        // 读回核验：WebView 里看到的会话 Cookie 必须与钥匙串完全一致（作用域、HttpOnly / Secure、值），否则不加载。
        let readBack: [HTTPCookie] = await cookieStore.allCookies()
        guard !isTornDown else { return }
        let verification: WebCookieSyncDecision = WebCookieBridge.reconcile(session: baseline, webCookies: Self.records(from: readBack), serverUrl: serverURL, now: Date())
        guard verification == .unchanged else {
            launchTask = nil
            enqueueFailure(.sessionInjectionFailed(detail: "写入后读回的登录 Cookie 与菜单栏的登录不一致"), fallbackURL: plan.targetURL)
            return
        }
        let observer: WebCookieStoreObserver = WebCookieStoreObserver { [weak self] in
            self?.scheduleCookieSync()
        }
        cookieStore.add(observer)
        cookieObserver = observer
        initialURL = plan.targetURL
        launchTask = nil
        if !isHiddenByUser {
            present()
        }
        startLoading(plan.targetURL)
    }

    private func startLoading(_ url: URL) {
        if webView.load(URLRequest(url: url)) == nil {
            enqueueFailure(.loadFailed(code: 0, domain: "WKWebView", description: "无法开始加载页面"), fallbackURL: url)
        }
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
        isHiddenByUser = true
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

    private static func records(from cookies: [HTTPCookie]) -> [WebCookieRecord] {
        var records: [WebCookieRecord] = []
        for cookie in cookies {
            records.append(WebCookieBridge.record(from: cookie))
        }
        return records
    }

    private func scheduleCookieSync() {
        guard !isTornDown else { return }
        let generation: UInt64 = syncSequencer.next()
        cookieSyncTask?.cancel()
        cookieSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: MainWindowController.cookieSyncDebounceNanoseconds)
            guard !Task.isCancelled, let self else { return }
            _ = await self.runCookieSync(generation: generation)
        }
    }

    /// 退出前立即同步一次：取消待执行的去抖任务，读取最新 Cookie 并处理完（含核验与写钥匙串）才返回。
    func flushCookieSync() async -> WebShellFlushOutcome {
        guard !isTornDown, cookieObserver != nil else { return .synced }
        cookieSyncTask?.cancel()
        cookieSyncTask = nil
        let generation: UInt64 = syncSequencer.next()
        return await runCookieSync(generation: generation)
    }

    private func runCookieSync(generation: UInt64) async -> WebShellFlushOutcome {
        guard !isTornDown else { return .synced }
        let cookies: [HTTPCookie] = await dataStore.httpCookieStore.allCookies()
        guard !isTornDown else { return .synced }
        // 挂起期间又有新的变化（或被立即同步取代）：这份读取结果已过期，交给更新的那一轮处理。
        guard syncSequencer.isCurrent(generation) else { return .superseded }
        let decision: WebCookieSyncDecision = WebCookieBridge.reconcile(session: baseline, webCookies: Self.records(from: cookies), serverUrl: serverURL, now: Date())
        switch decision {
        case .unchanged:
            lastRejectedCookieReason = nil
            return .synced
        case .loggedOut:
            if let failure = delegate?.mainWindowController(self, didDetectWebLogoutOf: baseline) {
                return .failed(failure)
            }
            return .synced
        case .rejected(let reason):
            if lastRejectedCookieReason != reason {
                lastRejectedCookieReason = reason
                enqueueNotice(title: "已拒绝保存主窗口中的登录变化", message: "\(reason)。为安全起见没有写入钥匙串，菜单栏继续使用原来的登录。", revealURL: nil)
            }
            return .synced
        case .renewed(let renewedCookies):
            guard let delegate = delegate else { return .synced }
            let result: WebRenewalResult = await delegate.mainWindowController(self, didRenewCookies: renewedCookies, basedOn: baseline)
            switch result {
            case .committed(let renewed):
                baseline = renewed
                lastRejectedCookieReason = nil
                return .synced
            case .stale, .ended:
                return .synced
            case .failed(let reason):
                enqueueNotice(title: "登录续期未保存", message: reason, revealURL: nil)
                return .failed(reason)
            }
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
            policy: navigationPolicy,
            nativeDropPath: nativeDropPath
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
        case .openNativeDrop:
            decisionHandler(.cancel)
            // 只有主框架（用户点链接 / 新窗口）才打开原生面板；子框架里的 /drop 直接拦截。
            if isMainFrame {
                delegate?.mainWindowControllerDidRequestNativeDrop(self)
            }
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
            policy: navigationPolicy,
            httpStatus: httpResponse?.statusCode
        )
        switch verdict {
        case .allow:
            decisionHandler(.allow)
        case .download:
            decisionHandler(.download)
        case .cancel:
            decisionHandler(.cancel)
        case .failHTTP(let status):
            decisionHandler(.cancel)
            let text: String = HTTPURLResponse.localizedString(forStatusCode: status)
            enqueueFailure(.loadFailed(code: status, domain: "HTTP", description: text), fallbackURL: response.url ?? currentSameOriginURL())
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
        let verdict: WebShellNewWindowVerdict = WebShellRouting.newWindowVerdict(url: navigationAction.request.url, policy: navigationPolicy, nativeDropPath: nativeDropPath)
        switch verdict {
        case .loadInPlace:
            if webView.load(navigationAction.request) == nil {
                enqueueFailure(.loadFailed(code: 0, domain: "WKWebView", description: "无法开始加载页面"), fallbackURL: currentSameOriginURL())
            }
        case .openExternally(let url):
            openExternally(url)
        case .openNativeDrop:
            delegate?.mainWindowControllerDidRequestNativeDrop(self)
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

    private func forget(_ download: WKDownload) -> WebShellDownloadStaging? {
        let key: ObjectIdentifier = ObjectIdentifier(download)
        downloads[key] = nil
        return downloadStagings.removeValue(forKey: key)
    }

    /// 清理本次下载独占的暂存目录；返回给用户看的附加说明（清理失败时），绝不静默吞掉。
    private func discardStaging(_ staging: WebShellDownloadStaging) -> String {
        do {
            try staging.discard()
            return ""
        } catch {
            return "\n未能清理临时文件（\(error.localizedDescription)）：\(staging.directory.path)"
        }
    }

    /// WebKit 写入本次下载独占的暂存目录（与下载目录同一卷），完成后再独占移入下载目录。
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        guard !isTornDown else {
            _ = forget(download)
            completionHandler(nil)
            return
        }
        let directory: URL = downloadsDirectory()
        do {
            let staging: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: suggestedFilename, destinationDirectory: directory)
            downloadStagings[ObjectIdentifier(download)] = staging
            completionHandler(staging.fileURL)
        } catch {
            _ = forget(download)
            completionHandler(nil)
            let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            enqueueNotice(title: "无法保存下载的文件", message: "「\(suggestedFilename)」没有下载：\(reason)", revealURL: nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let staging = forget(download) else { return }
        guard !isTornDown else {
            _ = discardStaging(staging)
            return
        }
        do {
            let savedURL: URL = try staging.finalize()
            let note: String = discardStaging(staging)
            let folder: String = savedURL.deletingLastPathComponent().lastPathComponent
            enqueueNotice(title: "下载完成", message: "已保存到「\(folder)」：\(savedURL.lastPathComponent)\(note)", revealURL: savedURL)
        } catch {
            let note: String = discardStaging(staging)
            let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            enqueueNotice(title: "下载失败", message: "「\(staging.fileName)」已下载，但无法移入下载目录：\(reason)\(note)", revealURL: nil)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let staging: WebShellDownloadStaging? = forget(download)
        // 只清理本次独占的暂存目录，下载目录里的文件一个都不碰。
        var note: String = ""
        if let staging = staging {
            note = discardStaging(staging)
        }
        guard !isTornDown else { return }
        let nsError: NSError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled && note.isEmpty {
            return
        }
        let name: String = staging?.fileName ?? "文件"
        enqueueNotice(title: "下载失败", message: "「\(name)」没有下载完成：\(nsError.localizedDescription)\(note)", revealURL: nil)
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
        announceIfHidden(presentation.title)
        presentNextSheet()
    }

    private func enqueueNotice(title: String, message: String, revealURL: URL?) {
        guard !isTornDown else { return }
        sheetQueue.append(.notice(title: title, message: message, revealURL: revealURL))
        announceIfHidden(title)
        presentNextSheet()
    }

    /// 窗口被用户关闭时只在菜单栏提示，等用户再次打开主窗口时再显示提示框。
    private func announceIfHidden(_ title: String) {
        if isHiddenByUser {
            delegate?.mainWindowController(self, hasPendingNoticeWhileHidden: title)
        }
    }

    private func presentNextSheet() {
        guard !isTornDown, !isHiddenByUser, !isPresentingSheet, !sheetQueue.isEmpty else { return }
        let next: MainWindowSheet = sheetQueue.removeFirst()
        isPresentingSheet = true
        // 用户刚要求打开（或正在使用）主窗口：需要选择的提示一定要看得见。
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
                startLoading(currentSameOriginURL())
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
