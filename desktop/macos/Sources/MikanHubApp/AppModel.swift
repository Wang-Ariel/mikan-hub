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
    private let api: APIClient
    private let authClient: DesktopAuthClient
    private let notifications: NotificationService
    /// 当前会话的固定快照与绑定在它上面的客户端：所有同步、发送、下载、删除、改名都走它，
    /// 切换账号后在途请求也不会改用新账号的 Cookie 或服务器。
    private var sessionSnapshot: StoredSession?
    private var sessionClient: DropClient?
    private var sendTask: Task<Void, Never>?
    /// 会话代际：换账号 / 退出 / 401 / 本机被移除时推进，旧任务的回调一律丢弃。
    private let epoch = SessionEpoch()
    private let sendGate = SendGate()
    private var engine: DropSyncEngine?
    private var syncTask: Task<Void, Never>?
    private var authTask: Task<Void, Never>?
    private var authAttempt = 0
    private var currentAccount: String?
    private var directory: DropDirectory?
    /// 当前会话的固定客户端（发送 / 下载 / SSE 共用）：主窗续期时就地轮换它的内存凭据，不重建同步引擎。
    private var sessionAPI: APIClient?
    /// 主窗内登出 / 换账号时删除钥匙串失败的那场登录：与主窗口是否还在无关，退出前会重试，仍失败就询问用户。
    private var pendingKeychainCleanup: StoredSession?
    /// 401 复核任务（同一时间只有一个）；`recheckResumesSync` 表示同步引擎因这次 401 停了，复核通过后要重新订阅。
    private var recheckTask: Task<Void, Never>?
    private var recheckResumesSync = false
    /// 复核通过后连续重新订阅的次数（订阅真正连上后清零）：服务端反复对订阅回 401 时按退避放慢，不会原地空转。
    private var consecutiveSyncRestarts = 0
    private(set) var pendingKeychainCleanupError: String?
    var onRequestShowPanel: () -> Void = {}
    /// 菜单栏「打开 Mikan Hub」：由 AppDelegate 打开 WKWebView 主窗口。
    var onRequestOpenMainWindow: () -> Void = {}
    /// 会话结束（退出登录 / 401 / 重新授权 / 主窗口内登出）：主窗口必须关闭并清空其数据存储。
    var onSessionEnded: () -> Void = {}
    /// 启动时补齐默认配置写盘失败的原因（设备标识未能保存时必须告诉用户）。
    private var startupConfigError: String?

    init(bundleId: String) {
        self.bundleId = bundleId
        let support = JSONFileConfigStore.defaultFileURL().deletingLastPathComponent()
        supportDirectory = support
        let store = JSONFileConfigStore(fileURL: support.appendingPathComponent("config.json"))
        var cfg = store.load()
        if cfg.ensureDefaults() {
            do {
                try store.save(cfg)
            } catch {
                startupConfigError = "无法保存本机配置（\(error.localizedDescription)），设备标识可能在下次启动时改变；请检查磁盘空间与权限后重启 Mikan Hub。"
            }
        }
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
        if let err = startupConfigError {
            show(.error, err)
        }
        guard !config.serverUrl.isEmpty else {
            auth = .signedOut
            return
        }
        switch vault.load(expectedServerUrl: config.serverUrl) {
        case let .loaded(session):
            // 冷启动恢复旧会话：只核验本机是否仍在服务端登记，绝不新建登记
            activateSession(session, displayName: session.userDisplayName ?? "已登录", allowRegistration: false)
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

    /// 进入某个账号的会话：先清空一切旧账号状态，再按新身份（固定会话快照）开始同步。
    private func activateSession(_ session: StoredSession, displayName: String, allowRegistration: Bool) {
        cancelInFlightWork()
        stopSync()
        clearAccountState()
        let account = AppConfig.accountKey(serverUrl: session.serverUrl, userId: session.userId)
        currentAccount = account
        sessionSnapshot = session
        let pinnedAPI: APIClient = api.pinned(to: session)
        sessionAPI = pinnedAPI
        let client = DropClient(api: pinnedAPI)
        sessionClient = client
        if config.lastTargetAccount != account, config.lastTarget != nil {
            // 换了账号：上一个账号的「上次发送」作废，绝不拿来预选或直发
            persist { $0.lastTarget = nil; $0.lastTargetAccount = nil }
        }
        let token = epoch.begin(identity: account)
        auth = .signedIn(displayName: displayName)
        startSync(token: token, account: account, client: client, allowRegistration: allowRegistration)
    }

    /// 结束会话（退出 / 401 / 开始新的授权）：先推进代际并取消在途发送，旧任务的回调全部作废，界面上不残留旧账号的数据。
    private func deactivateSession() {
        epoch.invalidate()
        cancelInFlightWork()
        stopSync()
        clearAccountState()
        currentAccount = nil
        sessionSnapshot = nil
        sessionClient = nil
        sessionAPI = nil
        recheckTask?.cancel()
        recheckTask = nil
        recheckResumesSync = false
        consecutiveSyncRestarts = 0
        connection = .signedOut
        onSessionEnded()
    }

    /// 取消在途发送：发送循环每项发送前也会核对代际，取消后剩余项一律不发。
    private func cancelInFlightWork() {
        sendTask?.cancel()
        sendTask = nil
    }

    private func clearAccountState() {
        inbox = []
        pending = nil
        directory = nil
        sections = []
        selection.reset()
        dropWarning = nil
    }

    private func startSync(token: SessionEpoch.Token, account: String, client: DropClient, allowRegistration: Bool) {
        let ledgerName = "notified-" + String(SHA256Digest.hex(Array(account.utf8)).prefix(16)) + ".json"
        let engine = DropSyncEngine(
            client: client,
            configStore: configStore,
            persistence: FileLedgerPersistence(url: supportDirectory.appendingPathComponent(ledgerName)),
            allowRegistration: allowRegistration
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
        // 新服务器地址必须先成功落盘才发起授权：写盘失败立即中止，绝不拿磁盘上的旧服务器去授权
        do {
            try persistStrict { c in
                if c.serverUrl != normalized {
                    c.lastTarget = nil
                    c.lastTargetAccount = nil
                }
                c.serverUrl = normalized
                c.deviceName = name.isEmpty ? AppConfig.defaultDeviceName() : name
            }
        } catch {
            show(.error, "无法保存服务器地址（\(error.localizedDescription)），已取消授权。请检查磁盘空间与权限后重试。")
            return
        }
        deactivateSession()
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
                    guard let session = result.session else {
                        self.auth = .signedOut
                        self.show(.error, "授权结果缺少登录会话，请重试")
                        return
                    }
                    // 用户亲自重新授权：先解除「本机已被移除」的停用状态——写盘失败立即中止，不写钥匙串、不报登录成功
                    do {
                        try self.persistStrict { $0.deviceDisabled = false }
                    } catch {
                        self.auth = .signedOut
                        self.show(.error, "登录未完成：无法保存本机状态（\(error.localizedDescription)）。请检查磁盘空间与权限后重新授权。")
                        return
                    }
                    // 原子提交：持锁再次核对本次授权仍是最新一次，才写入钥匙串（绝不先写后验）
                    let committed = try self.vault.save(session) { self.authAttempt == attempt }
                    guard committed else { return }
                    self.activateSession(session, displayName: result.userDisplayName ?? "已登录", allowRegistration: true)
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

    /// 退出：在主线程上同步完成「推进代际 + 取消在途发送 + 比较并删除钥匙串会话」，
    /// 服务端注销用旧会话的固定快照异步尽力完成——它晚到也碰不到之后的新登录。
    func logout() {
        let snapshot = sessionSnapshot ?? vault.current
        deactivateSession()
        auth = .signedOut
        do {
            if let s = snapshot {
                try vault.clear(ifMatching: s)
            } else {
                try vault.clear()
            }
        } catch {
            show(.error, (error as? LocalizedError)?.errorDescription ?? "退出登录失败")
            return
        }
        show(.info, "已退出登录，钥匙串中的会话已删除")
        if let s = snapshot {
            let client = authClient
            Task.detached { await client.revoke(s) }
        }
    }

    /// 401：只清除「出问题的那次登录」——如果钥匙串里已经是新的登录，什么都不删。
    /// `failed` 是发出该请求时固定的会话：主窗续期后，旧凭据请求晚到的 401 不会清掉续期后的新会话。
    private func handleUnauthorized(using failed: StoredSession?) {
        guard SessionCredentialPolicy.unauthorizedEndsSession(failed: failed, current: sessionSnapshot) else {
            recheckCurrentSession(resumeSync: false)
            return
        }
        endUnauthorizedSession()
    }

    /// 同步引擎收到 401 后已经停止，但无法确定那次请求用的是哪份凭据（主窗续期会就地轮换固定客户端的凭据）：
    /// 一律先用当前凭据复核，通过就用同一个客户端重新订阅，失效才退出。
    private func handleEngineUnauthorized() {
        recheckCurrentSession(resumeSync: true)
    }

    /// 用当前凭据调 `/api/family/me` 复核。离线等失败按退避重试并提示用户，不会让收件静默停在「未登录」。
    /// 复核期间会话被续期则用新会话重来；换账号 / 退出（代次变化）后任务自行结束，不会重启旧的订阅。
    private func recheckCurrentSession(resumeSync: Bool) {
        guard sessionSnapshot != nil else { return }
        if resumeSync {
            recheckResumesSync = true
            connection = .connecting
        }
        guard recheckTask == nil else { return }
        let token = epoch.current
        recheckTask = Task { [weak self] in
            var attempt: Int = 1
            while !Task.isCancelled {
                guard let model = self, model.epoch.isCurrent(token), let current = model.sessionSnapshot else { return }
                let checker = DesktopAuthClient(api: model.api.pinned(to: current))
                // 复核期间持有 model（App 生命周期内常驻）；返回后重新核对代次与会话。
                let result: Result<SessionCheckResult, Error>
                do {
                    result = .success(try await checker.checkSession())
                } catch {
                    result = .failure(error)
                }
                guard model.epoch.isCurrent(token), !Task.isCancelled else { return }
                guard let now = model.sessionSnapshot, StoredSession.sameLogin(now, current) else {
                    // 复核期间凭据又续期了：用最新的会话再复核一次。
                    continue
                }
                switch UnauthorizedRecheck.verdict(result: result, expectedUserId: current.userId, attempt: attempt) {
                case .resumeSync:
                    model.recheckTask = nil
                    if model.recheckResumesSync {
                        model.recheckResumesSync = false
                        model.consecutiveSyncRestarts += 1
                        let restarts: Int = model.consecutiveSyncRestarts
                        let delay: TimeInterval = restarts > 1 ? UnauthorizedRecheck.backoff(attempt: restarts - 1) : 0
                        model.restartSync(after: delay, token: token)
                    }
                    return
                case .endSession:
                    model.recheckTask = nil
                    model.recheckResumesSync = false
                    model.endUnauthorizedSession()
                    return
                case let .retry(delay, reason):
                    model.show(.warning, "暂时无法确认登录状态（\(reason)），\(Int(delay)) 秒后重试")
                    if model.recheckResumesSync {
                        model.connection = .reconnecting(retryIn: delay, reason: "正在确认登录状态…")
                    }
                    attempt += 1
                    try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                }
            }
        }
    }

    /// 同步引擎已因 401 停止：用同一个固定客户端（已是当前凭据）和同一份收件记录重新订阅，保证只有一条订阅。
    private func restartSync(after delay: TimeInterval, token: SessionEpoch.Token) {
        guard delay > 0 else {
            restartSyncNow(token: token)
            return
        }
        connection = .reconnecting(retryIn: delay, reason: "正在重新连接…")
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            self?.restartSyncNow(token: token)
        }
    }

    private func restartSyncNow(token: SessionEpoch.Token) {
        // 换账号 / 退出后（代次变化）绝不重启旧订阅。
        guard epoch.isCurrent(token), let account = currentAccount, let client = sessionClient else { return }
        stopSync()
        startSync(token: token, account: account, client: client, allowRegistration: false)
    }

    private func endUnauthorizedSession() {
        let snapshot = sessionSnapshot
        deactivateSession()
        auth = .signedOut
        do {
            if let s = snapshot { try vault.clear(ifMatching: s) }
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
            // 正在复核登录、准备重新订阅：引擎停止时报的「未登录」不显示，以免误导。
            if s == .signedOut && recheckResumesSync { break }
            if s == .connected { consecutiveSyncRestarts = 0 }
            connection = s
        case let .deviceRemoved(persistError):
            // 已通过 epoch 校验：推进代际、停止同步、取消在途发送，彻底清空收件 / 目录 / 选择 / 待发送内容，
            // 然后一次性给出包含写盘失败原因（如有）的最终告警
            epoch.invalidate()
            cancelInFlightWork()
            stopSync()
            clearAccountState()
            connection = .deviceRemoved
            config = configStore.load()
            var message = "本机已在 Mikan Hub 中被移除，「小橘传书」已停用且不会自动重新登记。如需继续使用，请在设置里点「重新授权登录…」。"
            if let err = persistError {
                message += "\n注意：停用状态未能保存到磁盘（\(err)），在重新授权前请不要重启 Mikan Hub。"
            }
            show(persistError == nil ? .warning : .error, message)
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
            handleEngineUnauthorized()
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
        guard case .signedIn = auth, let account = currentAccount, let client = sessionClient else {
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
        let epoch = self.epoch
        let token = epoch.current
        let engine = self.engine
        let deviceId = config.deviceId
        let usedSession: StoredSession? = sessionSnapshot
        sendTask = Task { [weak self] in
            let result = await AppModel.performSend(job, to: target, client: client, engine: engine, deviceId: deviceId) { @Sendable in
                // 每一项发送前都确认会话仍是发起时那一个、任务没被取消
                epoch.isCurrent(token) && !Task.isCancelled
            }
            gate.leave()
            guard let self else { return }
            self.isSending = false
            self.sendTask = nil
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
                if result.unauthorized { self.handleUnauthorized(using: usedSession) }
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

    private nonisolated static func performSend(_ job: PendingSend, to target: DropTarget, client: DropClient, engine: DropSyncEngine?, deviceId: String, shouldContinue: () -> Bool) async -> SendJobResult {
        var result = SendJobResult()
        switch job {
        case let .clipboard(content):
            if case .files = content {
                // 文件类剪贴板走整批预检 + 逐项核对会话
            } else if !shouldContinue() {
                result.clipboardError = SendBatch.sessionChangedReason
                return result
            }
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
                result.files = await FileSendJob.run(urls, client: client, fromDeviceId: deviceId, target: target, shouldContinue: shouldContinue) { engine?.rememberSent($0) }
            case .empty:
                result.clipboardError = "剪贴板为空"
            }
        case let .files(urls):
            // 先整批预检（可读性、大小、文件夹预打包），任一项不通过就 0 上传；之后逐项发送并逐项核对会话
            result.files = await FileSendJob.run(urls, client: client, fromDeviceId: deviceId, target: target, shouldContinue: shouldContinue) { engine?.rememberSent($0) }
        }
        return result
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
        guard let client = sessionClient else { return }
        let token = epoch.current
        let usedSession: StoredSession? = sessionSnapshot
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
                if (error as? MikanHubError)?.isUnauthorized == true { self.handleUnauthorized(using: usedSession) }
            }
        }
    }

    func delete(_ entry: InboxEntry) {
        guard let client = sessionClient else { return }
        let token = epoch.current
        let usedSession: StoredSession? = sessionSnapshot
        Task { [weak self] in
            do {
                try await client.deleteItem(id: entry.id)
                guard let self, self.epoch.isCurrent(token) else { return }
                self.inbox.removeAll { $0.id == entry.id }
            } catch {
                guard let self, self.epoch.isCurrent(token) else { return }
                self.show(.error, (error as? LocalizedError)?.errorDescription ?? "删除失败")
                if (error as? MikanHubError)?.isUnauthorized == true { self.handleUnauthorized(using: usedSession) }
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

    // MARK: Main window (WKWebView)

    /// 只有已登录、会话快照与服务器地址都有效时才能打开主窗口（免二次登录）。
    var canOpenMainWindow: Bool {
        mainWindowSession() != nil
    }

    /// 主窗口要沿用的会话与服务器地址；会话必须与当前配置的服务器同源（由 Core 再次核验）。
    func mainWindowSession() -> (session: StoredSession, serverURL: URL)? {
        guard case .signedIn = auth, let session = sessionSnapshot, let server = config.serverBaseURL else { return nil }
        return (session, server)
    }

    var webDownloadDirectory: URL {
        URL(fileURLWithPath: config.downloadDirectory, isDirectory: true)
    }

    func openMainWindow() {
        guard canOpenMainWindow else {
            show(.warning, "请先登录，再打开 Mikan Hub 主窗口")
            onRequestShowPanel()
            return
        }
        onRequestOpenMainWindow()
    }

    /// 菜单栏当前是否仍是 `baseline` 这场登录（续期后以续期后的会话为准）。
    func isCurrentLogin(_ baseline: StoredSession) -> Bool {
        guard case .signedIn = auth, let current = sessionSnapshot else { return false }
        return StoredSession.sameLogin(current, baseline)
    }

    /// 用候选会话调 `GET /api/family/me`：只读，不改任何状态。
    func verifyWebRenewal(_ candidate: StoredSession) async throws -> SessionCheckResult {
        let checker = DesktopAuthClient(api: api.pinned(to: candidate))
        return try await checker.checkSession()
    }

    /// 写回已核实的续期（调用方已在同一段主线程代码里确认代次仍有效）：先原子写钥匙串，
    /// 再就地轮换固定客户端的内存凭据——发送、下载与 SSE 继续用同一个同步引擎，收件去重记录不受影响。
    func commitWebRenewal(_ cookies: [StoredCookie], basedOn baseline: StoredSession) -> WebShellCommitResult {
        guard isCurrentLogin(baseline) else { return .stale }
        let renewed: StoredSession
        do {
            guard let written = try vault.replaceCookies(ifMatching: baseline, with: cookies) else { return .stale }
            renewed = written
        } catch {
            let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            show(.error, "主窗口中的登录续期未能写入钥匙串（\(reason)），下次启动可能需要重新授权登录。")
            return .failed("登录续期未能写入钥匙串（\(reason)），下次启动可能需要重新授权登录")
        }
        sessionSnapshot = renewed
        do {
            if try sessionAPI?.vault.replaceCookies(ifMatching: baseline, with: cookies) == nil {
                show(.warning, "登录已续期，但收发通道仍在使用续期前的凭据；如遇到登录失效提示，请重新打开 Mikan Hub。")
            }
        } catch {
            let reason: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            show(.warning, "登录已续期，但收发通道未能切换到新凭据（\(reason)）；如遇到登录失效提示，请重新打开 Mikan Hub。")
        }
        return .committed(renewed)
    }

    /// 主窗口里的会话结束（网页内登出 / 换了账号 / 服务端已不认可）：菜单栏同步退出并删除钥匙串会话。
    /// 返回 nil 表示已删除；删除失败时记下这场登录，退出 App 前会重试，并把失败原因返回给调用方。
    func endSessionFromWeb(baseline: StoredSession, reason: WebShellSessionEndReason) -> String? {
        guard let current = sessionSnapshot, StoredSession.sameLogin(current, baseline) else { return nil }
        let message: String
        let tone: Banner.Tone
        switch reason {
        case .webSignedOut:
            message = "已在 Mikan Hub 主窗口中退出登录，菜单栏也已同步退出"
            tone = .info
        case .accountChanged:
            message = "主窗口中登录了另一个账号。为避免把它当成当前账号保存，菜单栏已退出登录，请重新授权登录。"
            tone = .warning
        case .serverSignedOut:
            message = "主窗口中的登录已失效，菜单栏也已同步退出"
            tone = .info
        }
        deactivateSession()
        auth = .signedOut
        do {
            try vault.clear(ifMatching: baseline)
        } catch {
            let detail: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            let failure: String = "删除钥匙串会话失败：\(detail)"
            pendingKeychainCleanup = baseline
            pendingKeychainCleanupError = failure
            show(.error, "菜单栏已退出登录，但\(failure)。退出 Mikan Hub 前会再试一次。")
            onRequestShowPanel()
            return failure
        }
        show(tone, message)
        onRequestShowPanel()
        return nil
    }

    /// 重试删除之前没删掉的会话（读取钥匙串里实际保存的内容，绝不删除之后建立的新登录）。
    /// 返回 nil 表示已无待清理项；否则为仍然失败的原因。
    func retryPendingKeychainCleanup() -> String? {
        guard let pending = pendingKeychainCleanup else { return nil }
        do {
            try vault.deleteStoredSession(matching: pending)
            pendingKeychainCleanup = nil
            pendingKeychainCleanupError = nil
            return nil
        } catch {
            let detail: String = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            let failure: String = "删除钥匙串会话失败：\(detail)"
            pendingKeychainCleanupError = failure
            return failure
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
        guard let client = sessionClient else { return }
        let token = epoch.current
        let deviceId = config.deviceId
        let usedSession: StoredSession? = sessionSnapshot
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
                if (error as? MikanHubError)?.isUnauthorized == true { self.handleUnauthorized(using: usedSession) }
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
    /// 关键配置（服务器地址、停用状态）用这个版本：写盘失败直接抛错，由调用方中止流程。
    private func persistStrict(_ mutate: (inout AppConfig) -> Void) throws {
        var next = configStore.load()
        mutate(&next)
        try configStore.save(next)
        config = next
        rebuildSections()
    }

    /// 非关键偏好（下载目录、上次发送等）：写盘失败明确提示，不中止当前操作。
    @discardableResult
    private func persist(_ mutate: (inout AppConfig) -> Void) -> Bool {
        do {
            try persistStrict(mutate)
            return true
        } catch {
            show(.error, "保存设置失败：\(error.localizedDescription)")
            return false
        }
    }
}
