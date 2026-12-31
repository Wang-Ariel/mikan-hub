import AppKit
import SwiftUI

/// 与 Web 端 / 桌面授权页同一套暖米白配色，亮暗自适应。
enum Theme {
    static let background = dynamic(light: 0xFAF8F4, dark: 0x16130F)
    static let card = dynamic(light: 0xFFFFFF, dark: 0x211D18)
    static let line = dynamic(light: 0xE7E2D9, dark: 0x3A332B)
    static let text = dynamic(light: 0x0F172A, dark: 0xF5F1EA)
    static let muted = dynamic(light: 0x64748B, dark: 0xA8A29E)
    static let primary = Color(nsColor: hex(0xEA580C))
    static let primarySoft = dynamic(light: 0xFFF1E6, dark: 0x3A2416)
    static let success = dynamic(light: 0x15803D, dark: 0x4ADE80)
    static let warning = dynamic(light: 0xB45309, dark: 0xF59E0B)
    static let danger = dynamic(light: 0xB91C1C, dark: 0xF87171)

    static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return hex(isDark ? dark : light)
        })
    }

    static func hex(_ v: UInt32) -> NSColor {
        NSColor(
            srgbRed: CGFloat((v >> 16) & 0xFF) / 255.0,
            green: CGFloat((v >> 8) & 0xFF) / 255.0,
            blue: CGFloat(v & 0xFF) / 255.0,
            alpha: 1
        )
    }
}

struct CardModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(12)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.line, lineWidth: 1))
    }
}

extension View {
    func card() -> some View { modifier(CardModifier()) }
}

struct PrimaryButtonStyle: ButtonStyle {
    var enabled = true
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .foregroundColor(.white)
            .frame(maxWidth: .infinity, minHeight: 32)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.primary.opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)))
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .medium))
            .foregroundColor(Theme.text)
            .frame(maxWidth: .infinity, minHeight: 32)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(configuration.isPressed ? Theme.line : Theme.card))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.line, lineWidth: 1))
    }
}

/// 三个主操作按钮（剪贴板 / 文件 / 文件夹）。
struct TileButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, minHeight: 64)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(configuration.isPressed ? Theme.primarySoft : Theme.card))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line, lineWidth: 1))
    }
}
