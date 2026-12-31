// 生成 Mikan Hub 应用图标 iconset（纯 AppKit 绘制，无任何外部素材）：
//   swift desktop/macos/scripts/make-icon.swift <输出目录>/AppIcon.iconset
//   iconutil -c icns <输出目录>/AppIcon.iconset
// 也可加 --preview <png> 输出一张 1024px 预览图。
import AppKit
import Foundation

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
        green: CGFloat((hex >> 8) & 0xFF) / 255,
        blue: CGFloat(hex & 0xFF) / 255,
        alpha: alpha
    )
}

func drawIcon(in rect: NSRect) {
    let s = rect.width
    // macOS 圆角方形底板：暖米白
    let inset = s * 0.09
    let plate = NSBezierPath(roundedRect: rect.insetBy(dx: inset, dy: inset), xRadius: s * 0.2, yRadius: s * 0.2)
    NSGradient(starting: color(0xFFFDF9), ending: color(0xF3EDE3))!.draw(in: plate, angle: -90)
    color(0xE7E2D9).setStroke()
    plate.lineWidth = max(1, s * 0.006)
    plate.stroke()

    // 橘子
    let r = s * 0.27
    let center = NSPoint(x: s * 0.5, y: s * 0.46)
    let orange = NSBezierPath(ovalIn: NSRect(x: center.x - r, y: center.y - r * 0.96, width: r * 2, height: r * 1.92))
    NSGradient(starting: color(0xFDBA74), ending: color(0xEA580C))!.draw(in: orange, relativeCenterPosition: NSPoint(x: -0.35, y: 0.4))

    // 高光
    let shine = NSBezierPath(ovalIn: NSRect(x: center.x - r * 0.62, y: center.y + r * 0.28, width: r * 0.5, height: r * 0.32))
    color(0xFFFFFF, 0.35).setFill()
    shine.fill()

    // 叶子与果蒂
    let stemTop = NSPoint(x: center.x, y: center.y + r * 0.96)
    let stem = NSBezierPath()
    stem.move(to: NSPoint(x: stemTop.x, y: stemTop.y - r * 0.08))
    stem.line(to: NSPoint(x: stemTop.x - r * 0.04, y: stemTop.y + r * 0.22))
    stem.lineWidth = s * 0.022
    stem.lineCapStyle = .round
    color(0x7C4A1E).setStroke()
    stem.stroke()
    let leaf = NSBezierPath()
    leaf.move(to: NSPoint(x: stemTop.x, y: stemTop.y + r * 0.1))
    leaf.curve(to: NSPoint(x: stemTop.x + r * 0.78, y: stemTop.y + r * 0.42),
               controlPoint1: NSPoint(x: stemTop.x + r * 0.2, y: stemTop.y + r * 0.62),
               controlPoint2: NSPoint(x: stemTop.x + r * 0.6, y: stemTop.y + r * 0.62))
    leaf.curve(to: NSPoint(x: stemTop.x, y: stemTop.y + r * 0.1),
               controlPoint1: NSPoint(x: stemTop.x + r * 0.58, y: stemTop.y + r * 0.08),
               controlPoint2: NSPoint(x: stemTop.x + r * 0.22, y: stemTop.y - r * 0.02))
    NSGradient(starting: color(0x86EFAC), ending: color(0x16A34A))!.draw(in: leaf, angle: -30)

    // 传书纸飞机（白色）
    let p = NSBezierPath()
    let cx = center.x + r * 0.04, cy = center.y - r * 0.08, k = r * 0.58
    p.move(to: NSPoint(x: cx - k, y: cy - k * 0.05))
    p.line(to: NSPoint(x: cx + k, y: cy + k * 0.55))
    p.line(to: NSPoint(x: cx + k * 0.2, y: cy - k * 0.7))
    p.line(to: NSPoint(x: cx - k * 0.05, y: cy - k * 0.22))
    p.close()
    color(0xFFFFFF, 0.96).setFill()
    p.fill()
    let fold = NSBezierPath()
    fold.move(to: NSPoint(x: cx + k, y: cy + k * 0.55))
    fold.line(to: NSPoint(x: cx - k * 0.05, y: cy - k * 0.22))
    fold.lineWidth = max(1, s * 0.008)
    color(0xEA580C, 0.55).setStroke()
    fold.stroke()
}

func renderPNG(pixels: Int, to url: URL) throws {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ) else { throw NSError(domain: "make-icon", code: 1) }
    rep.size = NSSize(width: pixels, height: pixels)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSGraphicsContext.current?.imageInterpolation = .high
    drawIcon(in: NSRect(x: 0, y: 0, width: pixels, height: pixels))
    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { throw NSError(domain: "make-icon", code: 2) }
    try png.write(to: url)
}

let args = CommandLine.arguments
if let i = args.firstIndex(of: "--preview"), i + 1 < args.count {
    try renderPNG(pixels: 1024, to: URL(fileURLWithPath: args[i + 1]))
    exit(0)
}
guard args.count >= 2 else {
    FileHandle.standardError.write("usage: make-icon.swift <AppIcon.iconset> | --preview <file.png>\n".data(using: .utf8)!)
    exit(64)
}
let out = URL(fileURLWithPath: args[1], isDirectory: true)
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
for base in [16, 32, 128, 256, 512] {
    try renderPNG(pixels: base, to: out.appendingPathComponent("icon_\(base)x\(base).png"))
    try renderPNG(pixels: base * 2, to: out.appendingPathComponent("icon_\(base)x\(base)" + "@2x.png"))
}
print("iconset written: \(out.path)")
