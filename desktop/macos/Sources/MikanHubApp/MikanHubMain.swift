import AppKit

/// Mikan Hub 菜单栏客户端入口：纯 AppKit 生命周期 + SwiftUI 弹窗，LSUIElement 不占 Dock。
@main
enum MikanHubMain {
    @MainActor
    static func main() {
        let application = NSApplication.shared
        let delegate = AppDelegate()
        application.delegate = delegate
        // run() 不会返回，delegate 在整个进程生命周期内保持强引用
        withExtendedLifetime(delegate) {
            application.run()
        }
    }
}
