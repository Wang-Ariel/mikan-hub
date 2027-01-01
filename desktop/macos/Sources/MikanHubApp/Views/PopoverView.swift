import AppKit
import MikanHubCore
import SwiftUI
import UniformTypeIdentifiers

struct PopoverView: View {
    @ObservedObject var model: AppModel
    @State private var dropTargeted = false

    var body: some View {
        VStack(spacing: 0) {
            HeaderView(model: model)
            Rectangle().fill(Theme.line).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let banner = model.banner {
                        BannerView(banner: banner) { model.banner = nil }
                    }
                    switch model.auth {
                    case .signedOut, .authorizing:
                        LoginCard(model: model)
                    case .signedIn:
                        OpenMainWindowButton(model: model)
                        if let pending = model.pending {
                            PendingSendCard(model: model, pending: pending)
                        } else {
                            QuickActionsView(model: model)
                            TargetRow(model: model)
                        }
                        InboxSection(model: model)
                    }
                }
                .padding(14)
            }
            Rectangle().fill(Theme.line).frame(height: 1)
            FooterView(targeted: dropTargeted)
        }
        .frame(width: 380, height: 560)
        .background(Theme.background)
        .foregroundColor(Theme.text)
        .onDrop(of: [UTType.fileURL], isTargeted: $dropTargeted) { providers in
            DropLoader.loadFileURLs(providers) { outcome in model.receiveDrop(outcome, fromMenuBarIcon: false) }
            return true
        }
    }
}

enum DropLoader {
    /// 逐项加载拖放内容并记录每一项的结果（按原顺序），全部完成后交给 `DropIntake` 判定：
    /// 任一项不是本地文件或加载失败，整批阻断并说明原因，绝不只发一部分。
    static func loadFileURLs(_ providers: [NSItemProvider], completion: @escaping @MainActor (DropIntake.Outcome) -> Void) {
        let group = DispatchGroup()
        let box = SlotBox(count: providers.count)
        for (index, p) in providers.enumerated() {
            guard p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) else { continue }
            group.enter()
            _ = p.loadObject(ofClass: URL.self) { url, _ in
                if let url, url.isFileURL { box.set(index, url) }
                group.leave()
            }
        }
        let expected = providers.count
        group.notify(queue: .main) {
            let received = box.all
            Task { @MainActor in completion(DropIntake.evaluate(expected: expected, received: received)) }
        }
    }
}

/// 线程安全的按位置收集盒（拖放回调在任意线程触发）；未成功的位置保持 nil。
final class SlotBox: @unchecked Sendable {
    private let lock = NSLock()
    private var slots: [URL?]

    init(count: Int) {
        slots = Array(repeating: nil, count: count)
    }

    func set(_ index: Int, _ url: URL) {
        lock.lock(); defer { lock.unlock() }
        if slots.indices.contains(index) { slots[index] = url }
    }

    var all: [URL?] {
        lock.lock(); defer { lock.unlock() }
        return slots
    }
}

// MARK: - Header

struct HeaderView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(Theme.primary).frame(width: 30, height: 30)
                Image(systemName: "paperplane.fill").font(.system(size: 13, weight: .bold)).foregroundColor(.white)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text("小橘传书").font(.system(size: 14, weight: .semibold))
                ConnectionPill(auth: model.auth, connection: model.connection)
            }
            Spacer()
            Button { model.openWeb() } label: {
                Image(systemName: "safari").font(.system(size: 14))
            }
            .buttonStyle(.plain)
            .help("打开网页版 Mikan Hub")
            .disabled(model.config.serverUrl.isEmpty)
            SettingsMenu(model: model)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }
}

struct ConnectionPill: View {
    let auth: AuthState
    let connection: DropConnectionState

    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).font(.system(size: 11)).foregroundColor(Theme.muted).lineLimit(1)
        }
    }

    private var label: String {
        switch auth {
        case .signedOut: return "未登录"
        case .authorizing: return "等待浏览器授权…"
        case let .signedIn(name):
            switch connection {
            case .connected: return "\(name) · 已连接"
            case .connecting: return "\(name) · 连接中…"
            case let .reconnecting(retry, _): return "\(name) · \(Int(retry.rounded())) 秒后重连"
            case .deviceRemoved: return "本机已被移除"
            case .signedOut: return "未登录"
            }
        }
    }

    private var color: Color {
        if case .signedIn = auth {
            switch connection {
            case .connected: return Theme.success
            case .connecting, .reconnecting: return Theme.warning
            case .deviceRemoved, .signedOut: return Theme.danger
            }
        }
        return Theme.muted
    }
}

struct SettingsMenu: View {
    @ObservedObject var model: AppModel

    var body: some View {
        Menu {
            if case .signedIn = model.auth {
                Button(model.connection == .deviceRemoved ? "重新授权登录（恢复本机）…" : "重新授权登录…") { model.beginAuthorization() }
                Button("重命名本机…") { model.renameDevice() }
            }
            Toggle("开机自动启动", isOn: Binding(get: { model.loginItemEnabled }, set: { _ in model.toggleLoginItem() }))
            Toggle("收到文件自动保存", isOn: Binding(get: { model.config.autoDownloadFiles }, set: { _ in model.toggleAutoDownload() }))
            Divider()
            Button(model.quickActionInstalled ? "卸载 Finder 右键「小橘传书」" : "安装 Finder 右键「小橘传书」") { model.toggleQuickAction() }
            Button("更改下载目录…") { model.chooseDownloadDirectory() }
            Button("打开下载目录") { model.openDownloadDirectory() }
            Divider()
            if case .signedIn = model.auth {
                Button("退出登录") { model.logout() }
            }
            Button("退出 Mikan Hub") { NSApp.terminate(nil) }
        } label: {
            Image(systemName: "gearshape").font(.system(size: 14))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("设置")
    }
}

// MARK: - Banner

struct BannerView: View {
    let banner: Banner
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).foregroundColor(tint).font(.system(size: 13))
            Text(banner.text).font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button(action: dismiss) { Image(systemName: "xmark").font(.system(size: 10)) }
                .buttonStyle(.plain)
                .foregroundColor(Theme.muted)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10).fill(tint.opacity(0.1)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(tint.opacity(0.35), lineWidth: 1))
    }

    private var icon: String {
        switch banner.tone {
        case .info: return "info.circle"
        case .success: return "checkmark.circle"
        case .warning: return "exclamationmark.triangle"
        case .error: return "xmark.octagon"
        }
    }

    private var tint: Color {
        switch banner.tone {
        case .info: return Theme.muted
        case .success: return Theme.success
        case .warning: return Theme.warning
        case .error: return Theme.danger
        }
    }
}

// MARK: - Login

struct LoginCard: View {
    @ObservedObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("连接你的 Mikan Hub").font(.system(size: 15, weight: .semibold))
            Text("在浏览器里点一下「允许登录」即可，无需手动复制任何令牌。登录信息只保存在本机钥匙串。")
                .font(.system(size: 12)).foregroundColor(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            LabeledField(title: "服务器地址", placeholder: "hub.example.com", text: $model.serverDraft)
            LabeledField(title: "本机名称", placeholder: "我的 MacBook", text: $model.deviceNameDraft)
            if case let .authorizing(message) = model.auth {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(message).font(.system(size: 12)).foregroundColor(Theme.muted)
                }
                Button("取消") { model.cancelAuthorization() }.buttonStyle(SecondaryButtonStyle())
            } else {
                Button { model.beginAuthorization() } label: {
                    Label("在浏览器中授权登录", systemImage: "person.badge.key")
                }
                .buttonStyle(PrimaryButtonStyle(enabled: !model.serverDraft.trimmingCharacters(in: .whitespaces).isEmpty))
                .disabled(model.serverDraft.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .card()
    }
}

struct LabeledField: View {
    let title: String
    let placeholder: String
    @Binding var text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.system(size: 11, weight: .medium)).foregroundColor(Theme.muted)
            TextField(placeholder, text: $text)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(RoundedRectangle(cornerRadius: 8).fill(Theme.background))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
        }
    }
}

// MARK: - Main window entry

/// 打开 WKWebView 主窗口（沿用菜单栏的登录，无需再次登录）。
struct OpenMainWindowButton: View {
    @ObservedObject var model: AppModel

    var body: some View {
        Button { model.openMainWindow() } label: {
            Label("打开 Mikan Hub", systemImage: "macwindow")
        }
        .buttonStyle(SecondaryButtonStyle())
        .help("在独立窗口中打开 Mikan Hub")
    }
}

// MARK: - Quick actions & target

struct QuickActionsView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        HStack(spacing: 8) {
            tile("发剪贴板", "doc.on.clipboard", hint: "⌥⌘V") { model.prepareClipboard() }
            tile("选文件", "doc", hint: "≤ 50 MB") { model.chooseFiles(directories: false) }
            tile("选文件夹", "folder", hint: "自动打包") { model.chooseFiles(directories: true) }
        }
    }

    private func tile(_ title: String, _ icon: String, hint: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: icon).font(.system(size: 17)).foregroundColor(Theme.primary)
                Text(title).font(.system(size: 12, weight: .medium)).foregroundColor(Theme.text)
                Text(hint).font(.system(size: 10)).foregroundColor(Theme.muted)
            }
        }
        .buttonStyle(TileButtonStyle())
    }
}

struct TargetRow: View {
    @ObservedObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("发送到").font(.system(size: 12, weight: .medium)).foregroundColor(Theme.muted)
                Spacer()
                Button { model.refreshDirectory() } label: { Image(systemName: "arrow.clockwise").font(.system(size: 11)) }
                    .buttonStyle(.plain)
                    .foregroundColor(Theme.muted)
                    .help("刷新设备列表")
            }
            TargetPicker(model: model)
            if let warning = model.targetWarning {
                Label(warning, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11))
                    .foregroundColor(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct TargetPicker: View {
    @ObservedObject var model: AppModel

    var body: some View {
        Menu {
            if model.sections.isEmpty {
                Text("暂无其他设备或家人，请在手机或另一台电脑登录 Mikan Hub")
            }
            ForEach(model.sections) { section in
                Section(section.title) {
                    ForEach(section.options) { option in
                        Button {
                            model.select(option.target)
                        } label: {
                            if option.target.matches(model.selectedTarget) {
                                Label("\(option.target.displayName) — \(option.subtitle)", systemImage: "checkmark")
                            } else {
                                Text("\(option.target.displayName) — \(option.subtitle)")
                            }
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon).foregroundColor(Theme.primary)
                Text(model.selectedTarget?.displayName ?? "选择设备或家人").font(.system(size: 13, weight: .medium)).lineLimit(1)
                Spacer()
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 10)).foregroundColor(Theme.muted)
            }
            .padding(.horizontal, 10)
            .frame(height: 34)
            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.card))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(model.selectedTarget == nil ? Theme.warning.opacity(0.6) : Theme.line, lineWidth: 1))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
    }

    private var icon: String {
        guard let t = model.selectedTarget else { return "questionmark.circle" }
        if t.kind == .familyMember { return "person.crop.circle" }
        return t.isOwnDevice ? "laptopcomputer.and.iphone" : "iphone"
    }
}

// MARK: - Pending send (preview first)

struct PendingSendCard: View {
    @ObservedObject var model: AppModel
    let pending: PendingSend

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.system(size: 13, weight: .semibold))
            preview
            TargetPicker(model: model)
            if let warning = model.targetWarning {
                Label(warning, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11))
                    .foregroundColor(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Button("取消") { model.cancelPending() }.buttonStyle(SecondaryButtonStyle()).disabled(model.isSending)
                Button { model.sendPending() } label: {
                    if model.isSending {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("发送")
                    }
                }
                .buttonStyle(PrimaryButtonStyle(enabled: model.canSend))
                .disabled(!model.canSend)
                .keyboardShortcut(.defaultAction)
            }
        }
        .card()
    }

    private var title: String {
        switch pending {
        case .clipboard: return "发送剪贴板内容？"
        case let .files(urls): return urls.count == 1 ? "发送这个项目？" : "发送这 \(urls.count) 个项目？"
        }
    }

    @ViewBuilder
    private var preview: some View {
        switch pending {
        case let .clipboard(.text(text)):
            ScrollView {
                Text(text).font(.system(size: 12)).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
            }
            .frame(maxHeight: 120)
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.background))
            Text("\(text.count) 字").font(.system(size: 10)).foregroundColor(Theme.muted)
        case let .clipboard(.image(data, _)):
            if let image = NSImage(data: data) {
                Image(nsImage: image).resizable().scaledToFit().frame(maxHeight: 150).frame(maxWidth: .infinity)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            }
            Text(pending.summary).font(.system(size: 10)).foregroundColor(Theme.muted)
        case let .clipboard(.files(urls)), let .files(urls):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(urls.prefix(6).enumerated()), id: \.offset) { _, url in
                    FileRow(url: url)
                }
                if urls.count > 6 {
                    Text("…另有 \(urls.count - 6) 项").font(.system(size: 11)).foregroundColor(Theme.muted)
                }
            }
        case .clipboard(.empty):
            Text("剪贴板为空").foregroundColor(Theme.muted)
        }
    }
}

struct FileRow: View {
    let url: URL

    var body: some View {
        HStack(spacing: 8) {
            Image(nsImage: NSWorkspace.shared.icon(forFile: url.path)).resizable().frame(width: 20, height: 20)
            Text(url.lastPathComponent).font(.system(size: 12)).lineLimit(1).truncationMode(.middle)
            Spacer()
            Text(detail).font(.system(size: 10)).foregroundColor(Theme.muted)
        }
    }

    private var detail: String {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else { return "不存在" }
        if isDir.boolValue { return "文件夹 → .zip" }
        let size = ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.int64Value ?? 0
        return size > DropClient.maxFileBytes ? "超过 50 MB" : ByteFormat.human(size)
    }
}

// MARK: - Inbox

struct InboxSection: View {
    @ObservedObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("最近收件").font(.system(size: 12, weight: .medium)).foregroundColor(Theme.muted)
            if model.inbox.isEmpty {
                Text("还没有收到传书。家人发给你或这台 Mac 的文字和文件会出现在这里，24 小时后自动过期。")
                    .font(.system(size: 12))
                    .foregroundColor(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(model.inbox.enumerated()), id: \.element.id) { index, entry in
                        InboxRow(model: model, entry: entry)
                        if index < model.inbox.count - 1 {
                            Rectangle().fill(Theme.line).frame(height: 1).padding(.leading, 40)
                        }
                    }
                }
                .card()
            }
        }
    }
}

struct InboxRow: View {
    @ObservedObject var model: AppModel
    let entry: InboxEntry

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8).fill(Theme.primarySoft).frame(width: 30, height: 30)
                Image(systemName: icon).font(.system(size: 13)).foregroundColor(Theme.primary)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(entry.item.senderLabel).font(.system(size: 11)).foregroundColor(Theme.muted).lineLimit(1)
                    Spacer()
                    Text(RelativeTime.describe(entry.item.createdDate)).font(.system(size: 10)).foregroundColor(Theme.muted)
                }
                Text(primaryText).font(.system(size: 12)).lineLimit(2).truncationMode(.tail)
                if let err = entry.downloadError {
                    Text("自动保存失败：\(err)").font(.system(size: 10)).foregroundColor(Theme.danger).lineLimit(2)
                }
                HStack(spacing: 12) {
                    if entry.item.isText {
                        action("复制", "doc.on.doc") { model.copyText(entry) }
                    } else {
                        action(entry.localFileURL == nil ? "保存并打开" : "打开", "arrow.up.forward.app") { model.open(entry) }
                        action("在 Finder 中显示", "folder") { model.reveal(entry) }
                    }
                    Spacer()
                    action("删除", "trash") { model.delete(entry) }
                }
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 8)
    }

    private var icon: String {
        if entry.item.isText { return "text.alignleft" }
        if entry.item.isImage { return "photo" }
        return "doc"
    }

    private var primaryText: String {
        if entry.item.isText { return entry.item.text ?? "" }
        return "\(entry.item.filename ?? "文件") · \(ByteFormat.human(entry.item.size))"
    }

    private func action(_ title: String, _ icon: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Label(title, systemImage: icon).font(.system(size: 11))
        }
        .buttonStyle(.plain)
        .foregroundColor(Theme.primary)
    }
}

enum RelativeTime {
    static func describe(_ date: Date, now: Date = Date()) -> String {
        let s = max(0, now.timeIntervalSince(date))
        if s < 60 { return "刚刚" }
        if s < 3600 { return "\(Int(s / 60)) 分钟前" }
        if s < 86400 { return "\(Int(s / 3600)) 小时前" }
        return "\(Int(s / 86400)) 天前"
    }
}

// MARK: - Footer

struct FooterView: View {
    let targeted: Bool

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: targeted ? "tray.and.arrow.down.fill" : "tray.and.arrow.down")
                .foregroundColor(targeted ? Theme.primary : Theme.muted)
            Text(targeted ? "松开即可发送" : "把文件或文件夹拖到这里或菜单栏图标即可发送")
                .font(.system(size: 11))
                .foregroundColor(targeted ? Theme.primary : Theme.muted)
            Spacer()
        }
        .padding(.horizontal, 14)
        .frame(height: 34)
        .background(targeted ? Theme.primarySoft : Color.clear)
    }
}
