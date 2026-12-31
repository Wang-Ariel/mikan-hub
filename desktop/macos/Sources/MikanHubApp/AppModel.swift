import AppKit
import Foundation
import MikanHubCore

enum AuthState: Equatable {
    case signedOut
    case authorizing(message: String)
    case signedIn(displayName: String)
}

/// 剪贴板 / 拖放 / Finder 交给 App 的待发送内容：剪贴板永远先预览再发。
enum PendingSend: Equatable {
    case clipboard(ClipboardContent)
    case files([URL])

    var summary: String {
        switch self {
        case let .clipboard(c): return c.summary
        case let .files(urls):
            if urls.count == 1 { return urls[0].lastPathComponent }
            return "\(urls[0].lastPathComponent) 等 \(urls.count) 项"
        }
    }
}

struct InboxEntry: Identifiable, Equatable {
    let item: DropItem
    var localFileURL: URL?
    var downloadError: String?
    var id: String { item.id }
}

/// 一次发送的结果：逐项记录失败原因，便于明确告知用户。
struct SendOutcome {
    var sent = 0
    var failures: [(name: String, reason: String)] = []
    var unauthorized = false
}

struct Banner: Equatable {
    enum Tone { case info, success, warning, error }
    let tone: Tone
    let text: String
}

@MainActor
final class AppModel: ObservableObject {
    // MARK: Published state
    @Published private(set) var config: AppConfig
    @Published private(set) var auth: AuthState = .signedOut
    @Published private(set) var connection: DropConnectionState = .signedOut
    @Published private(set) var sections: [TargetSection] = []
    @Published private(set) var targetWarning: String?
    @Published var selectedTarget: DropTarget?
    @Published private(set) var inbox: [InboxEntry] = []
    @Published var pending: PendingSend?
    @Published private(set) var isSending = false
    @Published var banner: Banner?
    @Published private(set) var loginItemEnabled = false
    @Published private(set) var quickActionInstalled = false
    @Published var serverDraft: String
    @Published var deviceNameDraft: String

    // MARK: Collaborators
    let bundleId: String
    private let configStore: ConfigStore
    private let vault: SessionVault
    private let api: APIClient
    private let authClient: DesktopAuthClient
    private let dropClient: DropClient
    private let engine: DropSyncEngine
    private let notifications: NotificationService
    private var syncTask: Task<Void, Never>?
    private var authTask: Task<Void, Never>?
    private var directory: DropDirectory?
    var onRequestShowPanel: () -> Void = {}

    init(bundleId: String) {
        self.bundleId = bundleId
        let support = JSONFileConfigStore.defaultFileURL().deletingLastPathComponent()
        let store = JSONFileConfigStore(fileURL: support.appendingPathComponent("config.json"))
        var cfg = store.load()
        if cfg.ensureDefaults() { try? store.save(cfg) }
        configStore = store
        config = cfg
        serverDraft = cfg.serverUrl
        deviceNameDraft = cfg.deviceName
        let sessionVault = SessionVault(store: KeychainStore(service: bundleId + ".session"))
        vault = sessionVault
        let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "dev"
        let apiClient = APIClient(transport: URLSessionTransport(), vault: sessionVault, userAgent: "MikanHub-macOS/\(version)") { [store] in
            store.load().serverBaseURL
        }
        api = apiClient
        authClient = DesktopAuthClient(api: apiClient)
        let drop = DropClient(api: apiClient)
        dropClient = drop
        engine = DropSyncEngine(
            client: drop,
            configStore: store,
            persistence: FileLedgerPersistence(url: support.appendingPathComponent("notified.json"))
        )
        notifications = NotificationService()
        engine.onUpdate = { [weak self] update in
            Task { @MainActor in self?.apply(update) }
        }
        notifications.onAction = { [weak self] action in
            Task { @MainActor in self?.handleNotificationAction(action) }
        }
    }

    // MARK: Lifecycle

    func bootstrap() {
        FolderArchiver.purgeStale()
        notifications.configure()
        refreshIntegrations()
        guard !config.serverUrl.isEmpty else {
            auth = .signedOut
            return
        }
        switch vault.load(expectedServerUrl: config.serverUrl) {
        case let .loaded(session):
            auth = .signedIn(displayName: session.userDisplayName ?? "已登录")
            startSync()
        case .notFound:
            auth = .signedOut
        case let .invalid(reason):
            auth = .signedOut
            show(.warning, reason)
        }
    }

    func refreshIntegrations() {
        loginItemEnabled = LoginItemService.isEnabled
        quickActionInstalled = QuickActionGenerator.isInstalled()
    }

    private func startSync() {
        syncTask?.cancel()
        connection = .connecting
        let engine = self.engine
        syncTask = Task.detached(priority: .utility) {
            await engine.run()
        }
    }

    private func stopSync() {
        syncTask?.cancel()
        syncTask = nil
    }

    // MARK: Auth

    func beginAuthorization() {
        let normalized: String
        do {
            normalized = try AppConfig.normalizeServerUrl(serverDraft)
        } catch {
            show(.error, (error as? LocalizedError)?.errorDescription ?? "服务器地址无效")
            return
        }
        let name = deviceNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        persist { c in
            if c.serverUrl != normalized { c.lastTarget = nil }
            c.serverUrl = normalized
            c.deviceName = name.isEmpty ? AppConfig.defaultDeviceName() : name
        }
        serverDraft = normalized
        stopSync()
        authTask?.cancel()
        auth = .authorizing(message: "正在发起授权…")
        let client = authClient
        let deviceName = config.deviceName
        authTask = Task { [weak self] in
            do {
                let start = try await client.start(deviceName: deviceName)
                NSWorkspace.shared.open(start.authorizeURL)
                self?.auth = .authorizing(message: "已在浏览器打开授权页，请点「允许登录」")
                let result = try await client.waitForApproval(start) { update in
                    Task { @MainActor in
                        if update.status == .pending { self?.auth = .authorizing(message: update.message) }
                    }
                }
                guard let self else { return }
                switch result.status {
                case .approved:
                    self.auth = .signedIn(displayName: result.userDisplayName ?? "已登录")
                    self.show(.success, "登录成功，「小橘传书」已就绪")
                    self.startSync()
                case .denied, .expired, .pending:
                    self.auth = .signedOut
                    self.show(.warning, result.message)
                }
            } catch is CancellationError {
                self?.auth = .signedOut
            } catch {
                self?.auth = .signedOut
                self?.show(.error, (error as? LocalizedError)?.errorDescription ?? "授权失败")
            }
        }
    }

    func cancelAuthorization() {
        authTask?.cancel()
        authTask = nil
        auth = .signedOut
    }

    func logout() {
        stopSync()
        let client = authClient
        Task { [weak self] in
            do {
                try await client.logout()
                self?.auth = .signedOut
                self?.connection = .signedOut
                self?.sections = []
                self?.inbox = []
                self?.show(.info, "已退出登录，钥匙串中的会话已删除")
            } catch {
                self?.show(.error, (error as? LocalizedError)?.errorDescription ?? "退出登录失败")
            }
        }
    }

    // MARK: Sync updates

    private func apply(_ update: DropSyncUpdate) {
        switch update {
        case let .state(s):
            connection = s
            if s == .deviceRemoved {
                show(.warning, "本机已在其他设备上被移除，「小橘传书」已停止。重新登录即可再次登记。")
            }
        case let .directory(dir):
            directory = dir
            rebuildSections()
        case let .directoryFailed(msg):
            show(.warning, msg)
        case let .inbox(items):
            mergeInbox(items.filter { $0.incoming })
        case let .incoming(delivery):
            upsertInbox(InboxEntry(item: delivery.item, localFileURL: delivery.localFileURL, downloadError: delivery.downloadError))
            notifications.notify(delivery)
        case let .deleted(id):
            inbox.removeAll { $0.id == id }
        case .unauthorized:
            stopSync()
            try? vault.clear()
            auth = .signedOut
            show(.warning, "登录已失效，请在设置中重新授权登录")
        }
    }

    private func mergeInbox(_ items: [DropItem]) {
        for item in items where !inbox.contains(where: { $0.id == item.id }) {
            inbox.append(InboxEntry(item: item, localFileURL: nil, downloadError: nil))
        }
        inbox.sort { $0.item.createdAt > $1.item.createdAt }
        if inbox.count > 30 { inbox = Array(inbox.prefix(30)) }
    }

    private func upsertInbox(_ entry: InboxEntry) {
        inbox.removeAll { $0.id == entry.id }
        inbox.insert(entry, at: 0)
        if inbox.count > 30 { inbox = Array(inbox.prefix(30)) }
    }

    private func rebuildSections() {
        guard let dir = directory else { return }
        let result = TargetGrouping.sections(directory: dir, remembered: config.lastTarget)
        sections = result.sections
        targetWarning = result.resolution.warning
        if let current = selectedTarget, TargetSelectionGuard.isStillAvailable(current, in: dir) {
            return
        }
        // 只在护栏确认「上次发送」仍可用时预选；否则保持未选，绝不替用户换目标
        selectedTarget = result.resolution.target
    }

    func select(_ target: DropTarget) {
        selectedTarget = target
        targetWarning = nil
    }

    func refreshDirectory() {
        let engine = self.engine
        Task.detached { await engine.refreshDirectory() }
    }

    // MARK: Sending

    var canSend: Bool {
        if case .signedIn = auth, selectedTarget != nil, !isSending { return true }
        return false
    }

    /// 拖放到菜单栏 / Finder 快速操作：上次目标经护栏确认可用才直接发送，否则打开面板让用户选。
    func receiveFiles(_ urls: [URL], fromDrop: Bool) {
        let files = urls.filter { $0.isFileURL }
        guard !files.isEmpty else { return }
        guard case .signedIn = auth else {
            pending = .files(files)
            show(.warning, "请先在设置中授权登录 Mikan Hub")
            onRequestShowPanel()
            return
        }
        let plan = SendPlanner.plan(remembered: config.lastTarget, directory: engine.directory, directoryFresh: engine.isDirectoryFresh)
        switch plan {
        case let .sendNow(target) where fromDrop:
            selectedTarget = target
            pending = .files(files)
            sendPending()
        case .sendNow:
            pending = .files(files)
            onRequestShowPanel()
        case let .chooseTarget(warning):
            pending = .files(files)
            if let w = warning { targetWarning = w }
            onRequestShowPanel()
        }
    }

    func prepareClipboard() {
        let content = ClipboardReader.read()
        if case .empty = content {
            show(.info, "剪贴板里没有可发送的文字、图片或文件")
            pending = nil
        } else {
            pending = .clipboard(content)
        }
        onRequestShowPanel()
    }

    func chooseFiles(directories: Bool) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !directories
        panel.canChooseDirectories = directories
        panel.allowsMultipleSelection = true
        panel.resolvesAliases = true
        panel.prompt = "选择"
        panel.message = directories ? "选择要发送的文件夹（会打包为 .zip，≤ 50 MB）" : "选择要发送的文件（单个 ≤ 50 MB）"
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .OK, !panel.urls.isEmpty {
            pending = .files(panel.urls)
        }
        onRequestShowPanel()
    }

    func cancelPending() {
        pending = nil
    }

    func sendPending() {
        guard let job = pending, let target = selectedTarget else {
            if pending != nil { show(.warning, "请先选择发送目标") }
            return
        }
        guard case .signedIn = auth else {
            show(.warning, "请先在设置中授权登录 Mikan Hub")
            return
        }
        isSending = true
        show(.info, "正在发送到「\(target.displayName)」…")
        let client = dropClient
        let engine = self.engine
        let deviceId = config.deviceId
        Task { [weak self] in
            let outcome = await AppModel.performSend(job, to: target, client: client, engine: engine, deviceId: deviceId)
            guard let self else { return }
            self.isSending = false
            if outcome.failures.isEmpty {
                self.pending = nil
                self.persist { $0.lastTarget = target.toSaved() }
                self.show(.success, "已发送 \(outcome.sent) 项到「\(target.displayName)」")
            } else {
                // 部分失败：逐项列出原因，绝不静默丢件；保留待发送内容方便重试
                let detail = outcome.failures.prefix(3).map { "\($0.name)：\($0.reason)" }.joined(separator: "\n")
                let more = outcome.failures.count > 3 ? "\n…另有 \(outcome.failures.count - 3) 项失败" : ""
                if outcome.sent > 0 { self.persist { $0.lastTarget = target.toSaved() } }
                self.show(.error, "已发送 \(outcome.sent) 项，失败 \(outcome.failures.count) 项：\n\(detail)\(more)")
                if outcome.unauthorized { self.apply(.unauthorized) }
            }
        }
    }

    private nonisolated static func performSend(_ job: PendingSend, to target: DropTarget, client: DropClient, engine: DropSyncEngine, deviceId: String) async -> SendOutcome {
        var outcome = SendOutcome()
        func record(_ name: String, _ error: Error) {
            let e = error as? MikanHubError
            if e?.isUnauthorized == true { outcome.unauthorized = true }
            outcome.failures.append((name, e?.errorDescription ?? error.localizedDescription))
        }
        switch job {
        case let .clipboard(content):
            do {
                switch content {
                case let .text(text):
                    let item = try await client.sendText(fromDeviceId: deviceId, target: target, text: text)
                    engine.rememberSent(item)
                    outcome.sent += 1
                case let .image(data, _):
                    let name = "截图-\(AppModel.stamp()).png"
                    let item = try await client.sendData(fromDeviceId: deviceId, target: target, data: data, filename: name)
                    engine.rememberSent(item)
                    outcome.sent += 1
                case let .files(urls):
                    return await performSend(.files(urls), to: target, client: client, engine: engine, deviceId: deviceId)
                case .empty:
                    break
                }
            } catch {
                record("剪贴板", error)
            }
        case let .files(urls):
            for url in urls {
                let name = url.lastPathComponent
                do {
                    var isDir: ObjCBool = false
                    let exists = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir)
                    guard exists else { throw MikanHubError.validation("文件已不存在") }
                    if isDir.boolValue {
                        let archive = try FolderArchiver.pack(folder: url)
                        defer { archive.cleanup() }
                        let item = try await client.sendFile(fromDeviceId: deviceId, target: target, fileURL: archive.zipURL, filename: archive.filename)
                        engine.rememberSent(item)
                    } else {
                        let item = try await client.sendFile(fromDeviceId: deviceId, target: target, fileURL: url)
                        engine.rememberSent(item)
                    }
                    outcome.sent += 1
                } catch {
                    record(name, error)
                }
            }
        }
        return outcome
    }

    nonisolated static func stamp() -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f.string(from: Date())
    }

    // MARK: Inbox actions

    func copyText(_ entry: InboxEntry) {
        guard let text = entry.item.text else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        show(.success, "已复制到剪贴板")
    }

    func open(_ entry: InboxEntry) {
        if let url = entry.localFileURL, FileManager.default.fileExists(atPath: url.path) {
            NSWorkspace.shared.open(url)
            return
        }
        download(entry) { url in NSWorkspace.shared.open(url) }
    }

    func reveal(_ entry: InboxEntry) {
        if let url = entry.localFileURL, FileManager.default.fileExists(atPath: url.path) {
            NSWorkspace.shared.activateFileViewerSelecting([url])
            return
        }
        download(entry) { url in NSWorkspace.shared.activateFileViewerSelecting([url]) }
    }

    private func download(_ entry: InboxEntry, then action: @escaping (URL) -> Void) {
        let client = dropClient
        let dir = URL(fileURLWithPath: config.downloadDirectory, isDirectory: true)
        show(.info, "正在下载「\(entry.item.filename ?? "文件")」…")
        Task { [weak self] in
            do {
                let url = try await client.download(item: entry.item, to: dir)
                guard let self else { return }
                if let i = self.inbox.firstIndex(where: { $0.id == entry.id }) {
                    self.inbox[i].localFileURL = url
                    self.inbox[i].downloadError = nil
                }
                self.show(.success, "已保存到 \(url.deletingLastPathComponent().lastPathComponent)/\(url.lastPathComponent)")
                action(url)
            } catch {
                self?.show(.error, (error as? LocalizedError)?.errorDescription ?? "下载失败")
            }
        }
    }

    func delete(_ entry: InboxEntry) {
        let client = dropClient
        Task { [weak self] in
            do {
                try await client.deleteItem(id: entry.id)
                self?.inbox.removeAll { $0.id == entry.id }
            } catch {
                self?.show(.error, (error as? LocalizedError)?.errorDescription ?? "删除失败")
            }
        }
    }

    private func handleNotificationAction(_ action: NotificationService.Action) {
        switch action {
        case let .copy(text):
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case let .open(url):
            NSWorkspace.shared.open(url)
        case let .reveal(url):
            NSWorkspace.shared.activateFileViewerSelecting([url])
        case .showPanel:
            onRequestShowPanel()
        }
    }

    // MARK: Settings

    func openWeb() {
        guard let base = config.serverBaseURL else {
            show(.warning, "请先设置服务器地址")
            return
        }
        NSWorkspace.shared.open(base)
    }

    func toggleLoginItem() {
        do {
            try LoginItemService.setEnabled(!loginItemEnabled)
            refreshIntegrations()
            show(.success, loginItemEnabled ? "已开启开机自启" : "已关闭开机自启")
        } catch {
            refreshIntegrations()
            show(.error, "设置开机自启失败：\(error.localizedDescription)")
        }
    }

    func toggleQuickAction() {
        do {
            if quickActionInstalled {
                try QuickActionGenerator.uninstall(bundleId: bundleId)
                show(.success, "已移除 Finder 右键「小橘传书」")
            } else {
                try QuickActionGenerator.install(bundleId: bundleId)
                ServicesRefresher.refresh()
                show(.success, "已安装：在 Finder 里右键文件或文件夹 →「快速操作」→「小橘传书」")
            }
        } catch {
            show(.error, (error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
        refreshIntegrations()
    }

    func chooseDownloadDirectory() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: config.downloadDirectory)
        panel.prompt = "设为下载目录"
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .OK, let url = panel.url {
            persist { $0.downloadDirectory = url.path }
            show(.success, "收到的文件将保存到 \(url.lastPathComponent)")
        }
        onRequestShowPanel()
    }

    func openDownloadDirectory() {
        let url = URL(fileURLWithPath: config.downloadDirectory, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        NSWorkspace.shared.open(url)
    }

    func toggleAutoDownload() {
        persist { $0.autoDownloadFiles.toggle() }
    }

    // MARK: Helpers

    func show(_ tone: Banner.Tone, _ text: String) {
        banner = Banner(tone: tone, text: text)
    }

    private func persist(_ mutate: (inout AppConfig) -> Void) {
        var next = config
        mutate(&next)
        do {
            try configStore.save(next)
            config = next
            rebuildSections()
        } catch {
            show(.error, "保存设置失败：\(error.localizedDescription)")
        }
    }
}
