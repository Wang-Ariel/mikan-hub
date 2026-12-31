import AppKit
import MikanHubCore
import UserNotifications

/// 原生通知：文字可一键复制，文件可一键打开 / 在 Finder 中显示；点通知本身打开菜单栏面板。
/// 通知正文只放发件人和简短预览，不放完整内容。
final class NotificationService: NSObject, UNUserNotificationCenterDelegate {
    enum Action {
        case copy(String)
        case open(URL)
        case reveal(URL)
        case showPanel
    }

    static let textCategory = "MIKAN_DROP_TEXT"
    static let fileCategory = "MIKAN_DROP_FILE"
    static let copyAction = "MIKAN_COPY"
    static let openAction = "MIKAN_OPEN"
    static let revealAction = "MIKAN_REVEAL"

    var onAction: (Action) -> Void = { _ in }
    private var center: UNUserNotificationCenter { UNUserNotificationCenter.current() }

    func configure() {
        center.delegate = self
        let copy = UNNotificationAction(identifier: NotificationService.copyAction, title: "复制", options: [])
        let open = UNNotificationAction(identifier: NotificationService.openAction, title: "打开", options: [.foreground])
        let reveal = UNNotificationAction(identifier: NotificationService.revealAction, title: "在 Finder 中显示", options: [.foreground])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: NotificationService.textCategory, actions: [copy], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: NotificationService.fileCategory, actions: [open, reveal], intentIdentifiers: [], options: []),
        ])
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func notify(_ delivery: IncomingDelivery) {
        let item = delivery.item
        let content = UNMutableNotificationContent()
        content.title = "小橘传书 · 来自 \(item.senderLabel)"
        content.sound = .default
        var info: [String: Any] = ["itemId": item.id]
        if item.isText {
            let text = item.text ?? ""
            content.body = text.count > 120 ? String(text.prefix(120)) + "…" : text
            content.categoryIdentifier = NotificationService.textCategory
            info["text"] = text.count <= 100_000 ? text : String(text.prefix(100_000))
        } else {
            let name = item.filename ?? "文件"
            if let url = delivery.localFileURL {
                content.body = "\(name)（\(ByteFormat.human(item.size))）已保存到「\(url.deletingLastPathComponent().lastPathComponent)」"
                content.categoryIdentifier = NotificationService.fileCategory
                info["path"] = url.path
            } else if let err = delivery.downloadError {
                content.body = "\(name) 自动保存失败：\(err)。打开菜单栏面板可重试。"
            } else {
                content.body = "\(name)（\(ByteFormat.human(item.size))）— 打开菜单栏面板保存"
            }
        }
        content.userInfo = info
        let request = UNNotificationRequest(identifier: "drop-\(item.id)", content: content, trigger: nil)
        center.add(request) { _ in }
    }

    // 前台也展示横幅（菜单栏应用常驻前台进程）
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound, .list])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let path = info["path"] as? String
        // 只接受我们自己写进通知、且仍存在的本地文件路径
        let fileURL = path.map { URL(fileURLWithPath: $0) }.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
        switch response.actionIdentifier {
        case NotificationService.copyAction:
            if let text = info["text"] as? String { onAction(.copy(text)) }
        case NotificationService.openAction:
            if let u = fileURL { onAction(.open(u)) } else { onAction(.showPanel) }
        case NotificationService.revealAction:
            if let u = fileURL { onAction(.reveal(u)) } else { onAction(.showPanel) }
        default:
            onAction(.showPanel)
        }
        completionHandler()
    }
}
