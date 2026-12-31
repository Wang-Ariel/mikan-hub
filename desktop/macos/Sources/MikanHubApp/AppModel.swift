import AppKit
import Combine
import Foundation
import MikanHubCore

enum AuthState: Equatable {
    case signedOut
    case authorizing(message: String)
    case signedIn(displayName: String)
}

/// 剪贴板 / 拖放 / Finder 交给 App 的待发送内容：剪贴板永远先预览再发。
enum PendingSend: Equatable, Sendable {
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

/// 一次发送的完整结果（跨任务传回主线程，必须是 Sendable 值类型）。
struct SendJobResult: Sendable {
    var files = SendBatchResult()
    var clipboardSent = false
    var clipboardError: String?
    var clipboardUnauthorized = false

    var sentCount: Int { files.sent.count + (clipboardSent ? 1 : 0) }
    var unauthorized: Bool { files.unauthorized || clipboardUnauthorized }
    var allSucceeded: Bool { files.failed.isEmpty && clipboardError == nil }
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
    @Published private(set) var selection = TargetSelectionState()
    @Published private var dropWarning: String?
    @Published private(set) var inbox: [InboxEntry] = []
    @Published var pending: PendingSend?
    @Published private(set) var isSending = false
    @Published var banner: Banner?
    @Published private(set) var loginItemEnabled = false
    @Published private(set) var quickActionInstalled = false
    @Published var serverDraft: String
    @Published var deviceNameDraft: String

    var selectedTarget: DropTarget? { selection.selected }
    var targetWarning: String? { dropWarning ?? selection.warning }

    // MARK: Collaborators
    let bundleId: String
    private let configStore: JSONFileConfigStore
    private let supportDirectory: URL
    private let vault: SessionVault
    private let authClient: DesktopAuthClient
    private let dropClient: DropClient
    private let notifications: NotificationService
    /// 会话代际：换账号 / 退出 / 401 / 本机被移除时推进，旧任务的回调一律丢弃。
    private let epoch = SessionEpoch()
    private let sendGate = SendGate()
    private var engine: DropSyncEngine?
    private var syncTask: Task<Void, Never>?
    private var authTask: Task<Void, Never>?
    private var authAttempt = 0
    private var currentAccount: String?
    private var directory: DropDirectory?
    var onRequestShowPanel: () -> Void = {}

    init(bundleId: String) {
        self.bundleId = bundleId
        let support = JSONFileConfigStore.defaultFileURL().deletingLastPathComponent()
        supportDirectory = support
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
        authClient = DesktopAuthClient(api: apiClient)
        dropClient = DropClient(api: apiClient)
        notifications = NotificationService()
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
            activateSession(userId: session.userId, displayName: session.userDisplayName ?? "已登录")
        case .notFound:
            auth = .signedOut
        case let .invalid(reason):
            auth = .signedOut
            show(.warning, reason)
        }
    }

    func refreshIntegrations() {
        loginItemEnabled = LoginItemService.isEnabled
        quickActionInstalled = QuickActionGenerator.isInstalled(bundleId: bundleId)
    }

    /// 进入某个账号的会话：先清空一切旧账号状态，再按新身份开始同步。
    private func activateSession(userId: String?, displayName: String) {
        stopSync()
        clearAccountState()
        let account = AppConfig.accountKey(serverUrl: config.serverUrl, userId: userId)
        currentAccount = account
        if config.lastTargetAccount != account, config.lastTarget != nil {
            // 换了账号：上一个账号的「上次发送」作废，绝不拿来预选或直发
            persist { $0.lastTarget = nil; $0.lastTargetAccount = nil }
        }
        let token = epoch.begin(identity: account)
        auth = .signedIn(displayName: displayName)
        startSync(token: token, account: account)
    }

    /// 结束会话（退出 / 401 / 开始新的授权）：旧任务的回调全部作废，界面上不残留旧账号的数据。
    private func deactivateSession() {
        epoch.invalidate()
        stopSync()
        clearAccountState()
        currentAccount = nil
        connection = .signedOut
    }

    private func clearAccountState() {
        inbox = []
        pending = nil
        directory = nil
        sections = []
        selection.reset()
        dropWarning = nil
    }

    private func startSync(token: SessionEpoch.Token, account: String) {
        let ledgerName = "notified-" + String(SHA256Digest.hex(Array(account.utf8)).prefix(16)) + ".json"
        let engine = DropSyncEngine(
            client: dropClient,
            configStore: configStore,
            persistence: FileLedgerPersistence(url: supportDirectory.appendingPathComponent(ledgerName))
        )
        engine.onUpdate = { [weak self] update in
            Task { @MainActor in self?.apply(update, token: token) }
        }
        self.engine = engine
        connection = .connecting
        syncTask = Task.detached(priority: .utility) {
            await engine.run()
        }
    }

    private func stopSync() {
        syncTask?.cancel()
        syncTask = nil
        engine?.onUpdate = { _ in }
        engine = nil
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
        deactivateSession()
        persist { c in
            if c.serverUrl != normalized {
                c.lastTarget = nil
                c.lastTargetAccount = nil
            }
            c.serverUrl = normalized
            c.deviceName = name.isEmpty ? AppConfig.defaultDeviceName() : name
        }
        serverDraft = normalized
        authTask?.cancel()
        authAttempt += 1
        let attempt = authAttempt
        auth = .authorizing(message: "正在发起授权…")
        let client = authClient
        let deviceName = config.deviceName
        authTask = Task { [weak self] in
            do {
                let start = try await client.start(deviceName: deviceName)
                guard let self, self.authAttempt == attempt else { return }
                NSWorkspace.shared.open(start.authorizeURL)
                self.auth = .authorizing(message: "已在浏览器打开授权页，请点「允许登录」")
                let result = try await client.waitForApproval(start) { update in
                    Task { @MainActor [weak self] in
                        guard let self, self.authAttempt == attempt, update.status == .pending else { return }
                        self.auth = .authorizing(message: update.message)
                    }
                }
                guard self.authAttempt == attempt else { return }
                switch result.status {
                case .approved:
                    // 用户亲自重新授权：解除「本机已被移除」的停用状态
                    self.persist { $0.deviceDisabled = false }
                    self.activateSession(userId: result.userId, displayName: result.userDisplayName ?? "已登录")
                    self.show(.success, "登录成功，「小橘传书」已就绪")
                case .denied, .expired, .pending:
                    self.auth = .signedOut
                    self.show(.warning, result.message)
                }
            } catch is CancellationError {
                if self?.authAttempt == attempt { self?.auth = .signedOut }
            } catch {
                guard let self, self.authAttempt == attempt else { return }
                self.auth = .signedOut
                self.show(.error, (error as? LocalizedError)?.errorDescription ?? "授权失败")
            }
        }
    }

    func cancelAuthorization() {
        authAttempt += 1
        authTask?.cancel()
        authTask = nil
        auth = .signedOut
    }

    func logout() {
        deactivateSession()
        auth = .signedOut
        let client = authClient
        Task { [weak self] in
            do {
                try await client.logout()
                self?.show(.info, "已退出登录，钥匙串中的会话已删除")
            } catch {
                self?.show(.error, (error as? LocalizedError)?.errorDescription ?? "退出登录失败")
            }
        }
    }

    private func handleUnauthorized() {
        deactivateSession()
        auth = .signedOut
        do {
            try vault.clear()
        } catch {
            show(.error, (error as? LocalizedError)?.errorDescription ?? "清除失效会话失败")
            return
        }
        show(.warning, "登录已失效，请在设置中重新授权登录")
    }

    // MARK: Sync updates

    private func apply(_ update: DropSyncUpdate, token: SessionEpoch.Token) {
        // 旧会话（换账号 / 退出 / 401 之前）的回调一律丢弃
        guard epoch.isCurrent(token) else { return }
        switch update {
        case let .state(s):
            connection = s
            if s == .deviceRemoved {
                config = configStore.load()
                show(.warning, "本机已在 Mikan Hub 中被移除，「小橘传书」已停用且不会自动重新登记。如需继续使用，请在设置里点「重新授权登录…」。")
            }
        case let .directory(dir):
            directory = dir
            selection.directoryRefreshed(dir, remembered: rememberedTarget)
            rebuildSections()
        case let .directoryFailed(msg):
            selection.directoryFailed(msg)
        case let .inbox(items):
            mergeInbox(items.filter { $0.incoming })
        case let .incoming(delivery):
            upsertInbox(InboxEntry(item: delivery.item, localFileURL: delivery.localFileURL, downloadError: delivery.downloadError))
            notifications.notify(delivery)
        case let .deleted(id):
            inbox.removeAll { $0.id == id }
        case let .catchUpTruncated(limit):
            show(.warning, "离线期间收到的传书超过 \(limit) 条，更早的条目没有补收到，请在网页版 Mikan Hub 中查看。")
        case .unauthorized:
            handleUnauthorized()
        }
    }

    private var rememberedTarget: SavedDropTarget? {
        guard let account = currentAccount else { return nil }
        return config.rememberedTarget(forAccount: account)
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
        guard let dir = directory else {
            sections = []
            return
        }
        sections = TargetGrouping.sections(directory: dir, remembered: rememberedTarget).sections
    }

    func select(_ target: DropTarget) {
        selection.select(target)
        dropWarning = nil
    }

    func refreshDirectory() {
        guard let engine else { return }
        Task.detached { await engine.refreshDirectory() }
    }

    // MARK: Sending

    var canSend: Bool {
        if case .signedIn = auth, selection.selected != nil, !isSending, connection != .deviceRemoved { return true }
        return false
    }

    /// 拖放收件：任何一项无法解析为本地文件就整体阻断，不只发一部分。
    func receiveDrop(_ outcome: DropIntake.Outcome, fromMenuBarIcon: Bool) {
        switch outcome {
        case let .accepted(urls):
            receiveFiles(urls, fromDrop: fromMenuBarIcon)
        case let .rejected(reason):
            show(.error, reason)
            onRequestShowPanel()
        }
    }

    /// 拖到菜单栏图标：只有「未手选 + 目录可信且新鲜 + 上次目标仍可用」才直接发送；
    /// Finder 快速操作 / 面板内拖放 / 其余情况一律打开面板确认，绝不覆盖用户手选的目标。
    func receiveFiles(_ urls: [URL], fromDrop: Bool) {
        let files = urls.filter { $0.isFileURL }
        guard !files.isEmpty else { return }
        guard case .signedIn = auth else {
            pending = .files(files)
            show(.warning, "请先在设置中授权登录 Mikan Hub")
            onRequestShowPanel()
            return
        }
        guard connection != .deviceRemoved else {
            show(.warning, "本机已被移除，请先在设置里重新授权登录")
            onRequestShowPanel()
            return
        }
        if isSending || sendGate.isBusy {
            show(.warning, "上一批还在发送中，请稍后再拖入")
            onRequestShowPanel()
            return
        }
        let plan = selection.planDrop(remembered: rememberedTarget, directory: engine?.directory, directoryFresh: engine?.isDirectoryFresh ?? false)
        switch plan {
        case let .sendNow(target) where fromDrop:
            pending = .files(files)
            dropWarning = nil
            startSend(.files(files), to: target)
        case .sendNow:
            pending = .files(files)
            dropWarning = nil
            onRequestShowPanel()
        case let .chooseTarget(warning):
            pending = .files(files)
            dropWarning = warning
            onRequestShowPanel()
        }
    }

    func prepareClipboard() {
        let content = ClipboardReader.read()
        if case .empty = content {
            show(.info, "剪贴板里没有可发送的文字、图片或文件")
            if !isSending { pending = nil }
        } else if isSending {
            show(.warning, "上一批还在发送中，请稍后再发剪贴板")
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
        if panel.runModal() == .OK, !panel.urls.isEmpty, !isSending {
            pending = .files(panel.urls)
        }
        onRequestShowPanel()
    }

    func cancelPending() {
        guard !isSending else { return }
        pending = nil
        dropWarning = nil
    }

    /// 面板里的「发送」：用户已亲自确认目标。
    func sendPending() {
        guard let job = pending else { return }
        guard let target = selection.selected else {
            show(.warning, "请先选择发送目标")
            return
        }
        startSend(job, to: target)
    }

    /// 发送入口串行防重入；部分失败时只保留失败项供重试，已成功的绝不重发。
    private func startSend(_ job: PendingSend, to target: DropTarget) {
        guard case .signedIn = auth, let account = currentAccount else {
            show(.warning, "请先在设置中授权登录 Mikan Hub")
            return
        }
        guard sendGate.tryEnter() else {
            show(.info, "正在发送，请稍候…")
            return
        }
        isSending = true
        show(.info, "正在发送到「\(target.displayName)」…")
        let gate = sendGate
        let token = epoch.current
        let client = dropClient
        let engine = self.engine
        let deviceId = config.deviceId
        Task { [weak self] in
            let result = await AppModel.performSend(job, to: target, client: client, engine: engine, deviceId: deviceId)
            gate.leave()
            guard let self else { return }
            self.isSending = false
            // 发送途中换了账号 / 退出：结果不再写回界面，也不更新「上次发送」
            guard self.epoch.isCurrent(token) else { return }
            if result.sentCount > 0 {
                self.persist { $0.lastTarget = target.toSaved(); $0.lastTargetAccount = account }
            }
            if result.allSucceeded {
                self.pending = nil
                self.dropWarning = nil
                self.show(.success, "已发送 \(result.sentCount) 项到「\(target.displayName)」")
            } else {
                self.pending = AppModel.remaining(after: result, of: job)
                var lines = result.files.failed.prefix(3).map { "\($0.url.lastPathComponent)：\($0.reason)" }
                if let clipErr = result.clipboardError { lines.insert("剪贴板：\(clipErr)", at: 0) }
                let more = result.files.failed.count > 3 ? "\n…另有 \(result.files.failed.count - 3) 项失败" : ""
                self.show(.error, "已发送 \(result.sentCount) 项，失败 \(result.files.failed.count + (result.clipboardError == nil ? 0 : 1)) 项（面板里只保留失败项，可直接重试）：\n\(lines.joined(separator: "\n"))\(more)")
                if result.unauthorized { self.handleUnauthorized() }
            }
        }
    }

    /// 失败后待发送内容只剩失败项。
    nonisolated static func remaining(after result: SendJobResult, of job: PendingSend) -> PendingSend? {
        switch job {
        case .clipboard:
            if result.clipboardError != nil { return job }
            let retry = result.files.retryItems
            return retry.isEmpty ? nil : .files(retry)
        case .files:
            let retry = result.files.retryItems
            return retry.isEmpty ? nil : .files(retry)
        }
    }

    private nonisolated static func performSend(_ job: PendingSend, to target: DropTarget, client: DropClient, engine: DropSyncEngine?, deviceId: String) async -> SendJobResult {
        var result = SendJobResult()
        switch job {
        case let .clipboard(content):
            switch content {
            case let .text(text):
                do {
                    let item = try await client.sendText(fromDeviceId: deviceId, target: target, text: text)
                    engine?.rememberSent(item)
                    result.clipboardSent = true
                } catch {
                    let e = error as? MikanHubError
                    result.clipboardError = e?.errorDescription ?? error.localizedDescription
                    result.clipboardUnauthorized = e?.isUnauthorized == true
                }
            case let .image(data, _):
                do {
                    let name = "截图-\(AppModel.stamp()).png"
                    let item = try await client.sendData(fromDeviceId: deviceId, target: target, data: data, filename: name)
                    engine?.rememberSent(item)
                    result.clipboardSent = true
                } catch {
                    let e = error as? MikanHubError
                    result.clipboardError = e?.errorDescription ?? error.localizedDescription
                    result.clipboardUnauthorized = e?.isUnauthorized == true
                }
            case let .files(urls):
                result.files = await sendFiles(urls, to: target, client: client, engine: engine, deviceId: deviceId)
            case .empty:
                result.clipboardError = "剪贴板为空"
            }
        case let .files(urls):
            result.files = await sendFiles(urls, to: target, client: client, engine: engine, deviceId: deviceId)
        }
        return result
    }

    private nonisolated static func sendFiles(_ urls: [URL], to target: DropTarget, client: DropClient, engine: DropSyncEngine?, deviceId: String) async -> SendBatchResult {
        await SendBatch.run(urls) { url in
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else {
                throw MikanHubError.validation("文件已不存在")
            }
            if isDir.boolValue {
                let archive = try FolderArchiver.pack(folder: url)
                defer { archive.cleanup() }
                let item = try await client.sendFile(fromDeviceId: deviceId, target: target, fileURL: archive.zipURL, filename: archive.filename)
                engine?.rememberSent(item)
            } else {
                let item = try await client.sendFile(fromDeviceId: deviceId, target: target, fileURL: url)
                engine?.rememberSent(item)
            }
        }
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

    private func download(_ entry: InboxEntry, then action: @escaping @MainActor (URL) -> Void) {
        let client = dropClient
        let token = epoch.current
        let dir = URL(fileURLWithPath: config.downloadDirectory, isDirectory: true)
        show(.info, "正在下载「\(entry.item.filename ?? "文件")」…")
        Task { [weak self] in
            do {
                let url = try await client.download(item: entry.item, to: dir)
                guard let self, self.epoch.isCurrent(token) else { return }
                if let i = self.inbox.firstIndex(where: { $0.id == entry.id }) {
                    self.inbox[i].localFileURL = url
                    self.inbox[i].downloadError = nil
                }
                self.show(.success, "已保存到 \(url.deletingLastPathComponent().lastPathComponent)/\(url.lastPathComponent)")
                action(url)
            } catch {
                guard let self, self.epoch.isCurrent(token) else { return }
                self.show(.error, (error as? LocalizedError)?.errorDescription ?? "下载失败")
                if (error as? MikanHubError)?.isUnauthorized == true { self.handleUnauthorized() }
            }
        }
    }

    func delete(_ entry: InboxEntry) {
        let client = dropClient
        let token = epoch.current
        Task { [weak self] in
            do {
                try await client.deleteItem(id: entry.id)
                guard let self, self.epoch.isCurrent(token) else { return }
                self.inbox.removeAll { $0.id == entry.id }
            } catch {
                guard let self, self.epoch.isCurrent(token) else { return }
                self.show(.error, (error as? LocalizedError)?.errorDescription ?? "删除失败")
                if (error as? MikanHubError)?.isUnauthorized == true { self.handleUnauthorized() }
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

    /// 本机改名：服务端用 `PATCH /api/drop/devices/:id`，登记接口不会改已存在设备的名字。
    func renameDevice() {
        guard case .signedIn = auth else { return }
        let alert = NSAlert()
        alert.messageText = "重命名本机"
        alert.informativeText = "家人在「小橘传书」里看到的这台 Mac 的名字（最多 40 字）。"
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.stringValue = config.deviceName
        alert.accessoryView = field
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "取消")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else {
            onRequestShowPanel()
            return
        }
        let name = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else {
            show(.warning, "设备名称不能为空")
            onRequestShowPanel()
            return
        }
        let client = dropClient
        let token = epoch.current
        let deviceId = config.deviceId
        Task { [weak self] in
            do {
                let device = try await client.renameDevice(deviceId: deviceId, name: name)
                guard let self, self.epoch.isCurrent(token) else { return }
                self.persist { $0.deviceName = device.name }
                self.deviceNameDraft = device.name
                self.show(.success, "本机已改名为「\(device.name)」")
                self.refreshDirectory()
            } catch {
                guard let self, self.epoch.isCurrent(token) else { return }
                self.show(.error, (error as? LocalizedError)?.errorDescription ?? "改名失败")
                if (error as? MikanHubError)?.isUnauthorized == true { self.handleUnauthorized() }
            }
        }
        onRequestShowPanel()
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
                ServicesRefresher.refresh()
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

    /// 读-改-写最新落盘配置（同步引擎也会写 deviceDisabled，不能用内存里的旧副本覆盖它）。
    private func persist(_ mutate: (inout AppConfig) -> Void) {
        var next = configStore.load()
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
