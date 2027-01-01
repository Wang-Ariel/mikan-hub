import AppKit
import MikanHubCore
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, MainWindowControllerDelegate {
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var model: AppModel!
    private var hotKey: GlobalHotKey?
    private var dropReceiver: StatusItemDropReceiver?
    private var queuedActions: [LaunchAction] = []
    private var launched = false
    /// WKWebView 主窗口（只在已登录时创建；会话结束即销毁）。
    private var mainWindowController: MainWindowController?
    /// 主窗口可见 → `.regular`（Dock 图标），全部隐藏 → `.accessory`（菜单栏驻留）。
    private var activation = MainWindowActivationPolicy()
    private var mainMenuInstalled = false
    /// 退出前正在等待主窗口把登录状态同步到钥匙串（applicationShouldTerminate 返回了 terminateLater）。
    private var quitFlushInProgress = false
    /// 每次退出尝试的编号：上一次尝试遗留的超时任务不会影响新的尝试。
    private var quitAttempt: UInt64 = 0
    /// 退出前同步的最长等待时间，超时即询问用户，绝不无限期卡住退出。
    private static let quitFlushTimeoutNanoseconds: UInt64 = 5_000_000_000

    func applicationWillFinishLaunching(_ notification: Notification) {
        // 菜单栏常驻：不占 Dock（Info.plist 也声明了 LSUIElement）
        NSApp.setActivationPolicy(.accessory)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let bundleId = Bundle.main.bundleIdentifier ?? "org.mikanhub.mac"
        model = AppModel(bundleId: bundleId)
        model.onRequestShowPanel = { [weak self] in self?.showPopover() }
        model.onRequestOpenMainWindow = { [weak self] in self?.openMainWindow() }
        model.onSessionEnded = { [weak self] in self?.closeMainWindowForEndedSession() }

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = BrandArt.statusIcon()
            button.toolTip = "Mikan Hub · 小橘传书（可直接把文件拖到这里发送）"
            button.target = self
            button.action = #selector(togglePopover(_:))
            _ = button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        popover = NSPopover()
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        popover.contentSize = NSSize(width: 380, height: 560)
        popover.contentViewController = NSHostingController(rootView: PopoverView(model: model))

        // 拖放到菜单栏图标即发：注册在状态栏按钮所在窗口上
        if let window = statusItem.button?.window {
            let receiver = StatusItemDropReceiver { [weak self] outcome in
                self?.model.receiveDrop(outcome, fromMenuBarIcon: true)
            } onHover: { [weak self] hovering in
                self?.statusItem.button?.highlight(hovering)
            }
            window.registerForDraggedTypes([.fileURL])
            window.delegate = receiver
            dropReceiver = receiver
        }

        let key = GlobalHotKey { [weak self] in
            self?.model.prepareClipboard()
        }
        if model.config.hotkeyEnabled && !key.register() {
            model.show(.warning, "全局快捷键 ⌥⌘V 已被其他应用占用，可在菜单里点「发剪贴板」")
        }
        hotKey = key

        model.bootstrap()
        launched = true

        queuedActions.append(contentsOf: LaunchRouter.route(arguments: CommandLine.arguments))
        let pending = queuedActions
        queuedActions = []
        for action in pending {
            handle(action)
        }
    }

    /// Finder 快速操作 / 拖到 Dock 图标 / `open -b … <文件>` / `mikanhub://` 深链。
    func application(_ application: NSApplication, open urls: [URL]) {
        let actions = LaunchRouter.route(urls)
        if launched {
            for action in actions {
                handle(action)
            }
        } else {
            queuedActions.append(contentsOf: actions)
        }
    }

    /// 再次打开 App（Finder 双击 / 点 Dock 图标）：已登录时显示主窗口，未登录时仍弹出菜单栏面板。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard model.canOpenMainWindow else {
            showPopover()
            return false
        }
        let output: MainWindowActivationOutput = activation.handle(.appReopen)
        if output.isTerminating {
            return false
        }
        if output.shouldShowMainWindow || mainWindowController == nil {
            openMainWindow()
        } else {
            mainWindowController?.show()
        }
        return false
    }

    /// 退出前先把主窗口里的登录变化（网页内登出 / 续期）同步到钥匙串：等待中的去抖同步立即执行并等它完成；
    /// 超时或失败时询问用户是否仍要退出，绝不静默丢掉网页内的登出。
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // 上一次退出请求还在等待同步：这次请求不重复处理（上一次会给出结果）。
        guard !quitFlushInProgress else { return .terminateCancel }
        guard let controller = mainWindowController else {
            // 主窗已关闭，但之前主窗内登出时钥匙串没删掉：先重试，仍失败就询问，绝不静默退出。
            let cleanupFailure: String? = model?.retryPendingKeychainCleanup()
            let decision: WebShellQuitDecision = WebShellQuitPolicy.decision(after: .synced, pendingCleanup: cleanupFailure)
            return confirmQuit(decision) ? .terminateNow : .terminateCancel
        }
        quitFlushInProgress = true
        quitAttempt &+= 1
        let attempt: UInt64 = quitAttempt
        Task { [weak self] in
            var outcome: WebShellFlushOutcome = .superseded
            var round: Int = 0
            while round < WebShellQuitPolicy.maxFlushRounds {
                round += 1
                outcome = await controller.flushCookieSync()
                if outcome != .superseded {
                    break
                }
            }
            self?.finishQuit(after: outcome, attempt: attempt)
        }
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: AppDelegate.quitFlushTimeoutNanoseconds)
            self?.finishQuit(after: .failed("等待超时"), attempt: attempt)
        }
        return .terminateLater
    }

    private func finishQuit(after outcome: WebShellFlushOutcome, attempt: UInt64) {
        guard quitFlushInProgress, attempt == quitAttempt else { return }
        quitFlushInProgress = false
        // 同步里若有删除钥匙串失败的登出，这里再重试一次；仍失败就与同步结果一起交给用户决定。
        let cleanupFailure: String? = model?.retryPendingKeychainCleanup()
        let decision: WebShellQuitDecision = WebShellQuitPolicy.decision(after: outcome, pendingCleanup: cleanupFailure)
        NSApp.reply(toApplicationShouldTerminate: confirmQuit(decision))
    }

    /// `.quit` 直接同意；`.askUser` 弹出确认框，只有用户选「仍然退出」才退出。
    private func confirmQuit(_ decision: WebShellQuitDecision) -> Bool {
        switch decision {
        case .quit:
            return true
        case .askUser(let message):
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "确定要退出 Mikan Hub 吗？"
            alert.informativeText = message + "\n如果刚在主窗口里退出了登录，下次启动时菜单栏可能仍是登录状态。"
            alert.addButton(withTitle: "取消退出")
            alert.addButton(withTitle: "仍然退出")
            NSApp.activate(ignoringOtherApps: true)
            let response = alert.runModal()
            return response == .alertSecondButtonReturn
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        // 只有「退出」才真正终止进程；之后的窗口事件一律忽略，不再切换激活策略。
        _ = activation.handle(.quitRequested)
    }

    private func handle(_ action: LaunchAction) {
        switch action {
        case .showPanel:
            showPopover()
        case .sendClipboard:
            model.prepareClipboard()
        case let .sendFiles(urls):
            // Finder 右键是明确的发送意图，但仍然要在面板里确认目标后再发（fromDrop: false）
            model.receiveFiles(urls, fromDrop: false)
            showPopover()
        case .ignored:
            break
        }
    }

    @objc private func togglePopover(_ sender: Any?) {
        guard let popover else { return }
        if popover.isShown {
            popover.performClose(sender)
        } else {
            showPopover()
        }
    }

    // MARK: Main window

    private func openMainWindow() {
        guard let context = model.mainWindowSession() else {
            model.show(.warning, "请先登录，再打开 Mikan Hub 主窗口")
            showPopover()
            return
        }
        if let popover, popover.isShown {
            popover.performClose(nil)
        }
        if let existing = mainWindowController, existing.serves(session: context.session, serverURL: context.serverURL) {
            existing.show()
            return
        }
        closeMainWindowForEndedSession()
        guard let policy = WebNavigationPolicy(serverUrl: context.serverURL) else {
            model.show(.error, "服务器地址不是有效的 http(s) 地址，无法打开 Mikan Hub 主窗口")
            showPopover()
            return
        }
        let controller = MainWindowController(
            session: context.session,
            serverURL: context.serverURL,
            navigationPolicy: policy,
            downloadsDirectory: { [weak self] in
                // 每次开始下载时读取当前设置；菜单栏改了下载目录后新的下载立即生效。
                self?.model.webDownloadDirectory ?? URL(fileURLWithPath: AppConfig.defaultDownloadDirectory(), isDirectory: true)
            },
            delegate: self
        )
        mainWindowController = controller
        controller.show()
    }

    /// 会话结束（菜单栏登出、授权失效、重新授权、主窗口内登出）：关闭主窗口并清空其数据存储。
    private func closeMainWindowForEndedSession() {
        guard let controller = mainWindowController else { return }
        mainWindowController = nil
        // 取消中的下载在 WebKit 确认停止后才清理暂存目录；那时主窗可能已释放，失败由菜单栏提示。
        let reporter: @MainActor @Sendable (String) -> Void = { [weak model] message in
            model?.show(.error, message)
        }
        controller.tearDown(reportCleanupFailure: reporter)
    }

    private func applyActivation(_ output: MainWindowActivationOutput) {
        guard !output.isTerminating else { return }
        let target: NSApplication.ActivationPolicy = output.mode == .regular ? .regular : .accessory
        if NSApp.activationPolicy() != target {
            NSApp.setActivationPolicy(target)
        }
        if output.mode == .regular {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    func mainWindowControllerWillShow(_ controller: MainWindowController) {
        guard controller === mainWindowController else { return }
        if !mainMenuInstalled {
            MainMenuBuilder.install()
            mainMenuInstalled = true
        }
        applyActivation(activation.handle(.windowOpened(MainWindowController.windowID)))
    }

    func mainWindowControllerDidHide(_ controller: MainWindowController) {
        applyActivation(activation.handle(.windowHidden(MainWindowController.windowID)))
    }

    func mainWindowController(_ controller: MainWindowController, verifyRenewalCandidate candidate: StoredSession) async throws -> SessionCheckResult {
        try await model.verifyWebRenewal(candidate)
    }

    func mainWindowController(_ controller: MainWindowController, isCurrentLogin baseline: StoredSession) -> Bool {
        guard controller === mainWindowController else { return false }
        return model.isCurrentLogin(baseline)
    }

    func mainWindowController(_ controller: MainWindowController, commitRenewal cookies: [StoredCookie], basedOn baseline: StoredSession) -> WebShellCommitResult {
        guard controller === mainWindowController else { return .stale }
        return model.commitWebRenewal(cookies, basedOn: baseline)
    }

    func mainWindowController(_ controller: MainWindowController, endSessionFor baseline: StoredSession, reason: WebShellSessionEndReason) -> String? {
        guard controller === mainWindowController else { return nil }
        return model.endSessionFromWeb(baseline: baseline, reason: reason)
    }

    /// 网页版 /drop 会在主窗口的临时存储里另行登记一台设备、还会把本机列为可选目标，所以改用原生面板。
    func mainWindowControllerDidRequestNativeDrop(_ controller: MainWindowController) {
        guard controller === mainWindowController else { return }
        showPopover()
    }

    func mainWindowController(_ controller: MainWindowController, hasPendingNoticeWhileHidden title: String) {
        guard controller === mainWindowController else { return }
        model.show(.info, "Mikan Hub 主窗口有新的提示：\(title)。点「打开 Mikan Hub」查看。")
    }

    // MARK: Popover

    func showPopover() {
        guard let button = statusItem?.button, let popover else { return }
        model.refreshIntegrations()
        if !popover.isShown {
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
        NSApp.activate(ignoringOtherApps: true)
        popover.contentViewController?.view.window?.makeKey()
    }
}

/// 状态栏按钮窗口的拖放目标：只接受文件 URL，一次拖入的多个文件 / 文件夹整体交给模型。
final class StatusItemDropReceiver: NSObject, NSWindowDelegate, NSDraggingDestination {
    private let onDrop: (DropIntake.Outcome) -> Void
    private let onHover: (Bool) -> Void

    init(onDrop: @escaping (DropIntake.Outcome) -> Void, onHover: @escaping (Bool) -> Void) {
        self.onDrop = onDrop
        self.onHover = onHover
    }

    private func fileURLs(_ info: NSDraggingInfo) -> [URL] {
        let objects = info.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
        return (objects as? [URL]) ?? []
    }

    func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard !fileURLs(sender).isEmpty else { return [] }
        onHover(true)
        return .copy
    }

    func draggingExited(_ sender: NSDraggingInfo?) {
        onHover(false)
    }

    func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        !fileURLs(sender).isEmpty
    }

    func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        onHover(false)
        // 逐项核对：拖入的每一项都必须是本地文件，否则整批阻断并提示（不静默丢项）
        let items = sender.draggingPasteboard.pasteboardItems ?? []
        let received: [URL?] = items.map { item in
            guard let raw = item.string(forType: .fileURL), let url = URL(string: raw), url.isFileURL else { return nil }
            return url.standardizedFileURL
        }
        onDrop(DropIntake.evaluate(expected: max(items.count, 1), received: received))
        return true
    }
}
