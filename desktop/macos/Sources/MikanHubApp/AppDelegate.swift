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
            downloadsDirectory: model.webDownloadDirectory,
            delegate: self
        )
        mainWindowController = controller
        controller.show()
    }

    /// 会话结束（菜单栏登出、授权失效、重新授权、主窗口内登出）：关闭主窗口并清空其数据存储。
    private func closeMainWindowForEndedSession() {
        guard let controller = mainWindowController else { return }
        mainWindowController = nil
        controller.tearDown()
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

    func mainWindowController(_ controller: MainWindowController, didRenewCookies cookies: [StoredCookie], basedOn baseline: StoredSession) -> StoredSession? {
        guard controller === mainWindowController else { return nil }
        return model.applyWebRenewal(cookies, basedOn: baseline)
    }

    func mainWindowController(_ controller: MainWindowController, didDetectWebLogoutOf baseline: StoredSession) {
        guard controller === mainWindowController else { return }
        model.handleWebLogout(basedOn: baseline)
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
