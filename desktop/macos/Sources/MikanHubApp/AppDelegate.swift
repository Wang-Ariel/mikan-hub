import AppKit
import MikanHubCore
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate {
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var model: AppModel!
    private var hotKey: GlobalHotKey?
    private var dropReceiver: StatusItemDropReceiver?
    private var queuedActions: [LaunchAction] = []
    private var launched = false

    func applicationWillFinishLaunching(_ notification: Notification) {
        // 菜单栏常驻：不占 Dock（Info.plist 也声明了 LSUIElement）
        NSApp.setActivationPolicy(.accessory)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let bundleId = Bundle.main.bundleIdentifier ?? "org.mikanhub.mac"
        model = AppModel(bundleId: bundleId)
        model.onRequestShowPanel = { [weak self] in self?.showPopover() }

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

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPopover()
        return false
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
