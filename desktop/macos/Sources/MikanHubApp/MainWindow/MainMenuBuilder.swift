import AppKit

/// 主窗口打开时使用的最小应用菜单。LSUIElement 应用默认没有主菜单，
/// 没有「编辑」菜单时 ⌘C / ⌘V / ⌘A / ⌘Z 在 WKWebView 里不生效，所以这里显式提供。
/// 菜单项都以 nil 为 target，沿响应链交给当前第一响应者（WKWebView / 文本框 / 窗口 / NSApp）。
enum MainMenuBuilder {
    @MainActor
    static func install() {
        let mainMenu: NSMenu = NSMenu(title: "Mikan Hub")
        mainMenu.addItem(submenuItem(appMenu()))
        mainMenu.addItem(submenuItem(editMenu()))
        let windowMenu: NSMenu = windowMenu()
        mainMenu.addItem(submenuItem(windowMenu))
        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    @MainActor
    private static func submenuItem(_ menu: NSMenu) -> NSMenuItem {
        let item: NSMenuItem = NSMenuItem(title: menu.title, action: nil, keyEquivalent: "")
        item.submenu = menu
        return item
    }

    @MainActor
    private static func appMenu() -> NSMenu {
        let menu: NSMenu = NSMenu(title: "Mikan Hub")
        menu.addItem(NSMenuItem(title: "关于 Mikan Hub", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "隐藏 Mikan Hub", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "退出 Mikan Hub", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        return menu
    }

    @MainActor
    private static func editMenu() -> NSMenu {
        let menu: NSMenu = NSMenu(title: "编辑")
        menu.addItem(NSMenuItem(title: "撤销", action: Selector(("undo:")), keyEquivalent: "z"))
        let redo: NSMenuItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        menu.addItem(redo)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        menu.addItem(NSMenuItem(title: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        menu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        menu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        return menu
    }

    @MainActor
    private static func windowMenu() -> NSMenu {
        let menu: NSMenu = NSMenu(title: "窗口")
        menu.addItem(NSMenuItem(title: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        menu.addItem(NSMenuItem(title: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        return menu
    }
}
