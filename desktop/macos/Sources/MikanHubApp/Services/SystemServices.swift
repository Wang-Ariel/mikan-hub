import AppKit
import Carbon.HIToolbox
import ServiceManagement

/// 开机自启（macOS 13+ `SMAppService.mainApp`，无需辅助 App，用户可在「系统设置 → 通用 → 登录项」随时关闭）。
enum LoginItemService {
    static var isEnabled: Bool {
        SMAppService.mainApp.status == .enabled
    }

    static func setEnabled(_ enabled: Bool) throws {
        if enabled {
            try SMAppService.mainApp.register()
        } else {
            try SMAppService.mainApp.unregister()
        }
    }
}

/// 让系统立即识别新装 / 卸载的 Finder 快速操作（best-effort，不成功也只是需要稍等或重新登录）。
enum ServicesRefresher {
    static func refresh() {
        NSUpdateDynamicServices()
        let pbs = "/System/Library/CoreServices/pbs"
        guard FileManager.default.isExecutableFile(atPath: pbs) else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: pbs)
        p.arguments = ["-update"]
        try? p.run()
    }
}

/// 全局快捷键 ⌥⌘V（Carbon `RegisterEventHotKey`：系统自带，无需辅助功能 / 输入监控权限）。
final class GlobalHotKey {
    private var hotKeyRef: EventHotKeyRef?
    private var handlerRef: EventHandlerRef?
    private let action: () -> Void

    init(action: @escaping () -> Void) {
        self.action = action
    }

    deinit {
        unregister()
    }

    /// 默认 ⌥⌘V；被其他应用占用时返回 false，调用方据此提示（不静默失效）。
    @discardableResult
    func register(keyCode: UInt32 = UInt32(kVK_ANSI_V), modifiers: UInt32 = UInt32(optionKey | cmdKey)) -> Bool {
        unregister()
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let installStatus = InstallEventHandler(GetApplicationEventTarget(), { _, _, userData in
            guard let userData else { return noErr }
            let me = Unmanaged<GlobalHotKey>.fromOpaque(userData).takeUnretainedValue()
            DispatchQueue.main.async { me.action() }
            return noErr
        }, 1, &eventType, selfPtr, &handlerRef)
        guard installStatus == noErr else { return false }
        let hotKeyID = EventHotKeyID(signature: OSType(0x4D_4B_4E_48), id: 1) // 'MKNH'
        let status = RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
        if status != noErr {
            unregister()
            return false
        }
        return true
    }

    func unregister() {
        if let ref = hotKeyRef {
            UnregisterEventHotKey(ref)
            hotKeyRef = nil
        }
        if let h = handlerRef {
            RemoveEventHandler(h)
            handlerRef = nil
        }
    }
}

/// 菜单栏橘子图标（模板图，自动适配亮 / 暗菜单栏）与应用内品牌色。
enum BrandArt {
    static func statusIcon() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setFill()
            NSColor.black.setStroke()
            // 橘子果身
            let body = NSBezierPath(ovalIn: NSRect(x: 2.5, y: 1.5, width: 13, height: 12.5))
            body.lineWidth = 1.6
            body.stroke()
            // 果蒂与叶子
            let stem = NSBezierPath()
            stem.move(to: NSPoint(x: 9, y: 13.6))
            stem.line(to: NSPoint(x: 9, y: 16))
            stem.lineWidth = 1.4
            stem.lineCapStyle = .round
            stem.stroke()
            let leaf = NSBezierPath()
            leaf.move(to: NSPoint(x: 9.3, y: 15.2))
            leaf.curve(to: NSPoint(x: 14.6, y: 16.4), controlPoint1: NSPoint(x: 10.8, y: 17.6), controlPoint2: NSPoint(x: 13.4, y: 17.6))
            leaf.curve(to: NSPoint(x: 9.3, y: 15.2), controlPoint1: NSPoint(x: 13.2, y: 14.6), controlPoint2: NSPoint(x: 10.8, y: 14.2))
            leaf.fill()
            // 传书箭头
            let arrow = NSBezierPath()
            arrow.move(to: NSPoint(x: 9, y: 4.6))
            arrow.line(to: NSPoint(x: 9, y: 10.2))
            arrow.move(to: NSPoint(x: 6.6, y: 7.9))
            arrow.line(to: NSPoint(x: 9, y: 10.4))
            arrow.line(to: NSPoint(x: 11.4, y: 7.9))
            arrow.lineWidth = 1.5
            arrow.lineCapStyle = .round
            arrow.lineJoinStyle = .round
            arrow.stroke()
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Mikan Hub 小橘传书"
        return image
    }
}
