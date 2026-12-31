import AppKit
import MikanHubCore

/// 剪贴板内容（优先级：文件 → 图片 → 文字），发送前一律先在面板里预览。
enum ClipboardContent: Equatable, Sendable {
    case text(String)
    case image(Data, NSSize)
    case files([URL])
    case empty

    var summary: String {
        switch self {
        case let .text(t):
            let oneLine = t.replacingOccurrences(of: "\n", with: " ")
            return oneLine.count > 40 ? String(oneLine.prefix(40)) + "…" : oneLine
        case let .image(data, size):
            return "图片 \(Int(size.width))×\(Int(size.height)) · \(ByteFormat.human(Int64(data.count)))"
        case let .files(urls):
            return urls.count == 1 ? urls[0].lastPathComponent : "\(urls.count) 个文件"
        case .empty:
            return "剪贴板为空"
        }
    }
}

enum ClipboardReader {
    static func read(from pasteboard: NSPasteboard = .general) -> ClipboardContent {
        if let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            return .files(urls)
        }
        if let png = pasteboard.data(forType: .png), let image = NSImage(data: png) {
            return .image(png, image.size)
        }
        if let tiff = pasteboard.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
            return .image(png, NSSize(width: rep.pixelsWide, height: rep.pixelsHigh))
        }
        if let text = pasteboard.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .text(text)
        }
        return .empty
    }
}
