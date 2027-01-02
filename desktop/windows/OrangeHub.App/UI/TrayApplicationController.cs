using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using OrangeHub.App.Native;
using OrangeHub.App.Notifications;
using OrangeHub.App.Shell;
using OrangeHub.Core.Auth;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;

namespace OrangeHub.App.UI;

public sealed class TrayApplicationController : ApplicationContext
{
    private readonly IConfigStore _configStore;
    private readonly OrangeHubHttpClient _http;
    private readonly DropCoordinator _coordinator;
    private readonly MainShellHost _shellHost;
    private readonly GlobalHotkeyManager _hotkeyManager;
    private readonly SynchronizationContext _uiSync;
    private readonly List<string> _pendingSendFilesQueue = new();

    private readonly NotifyIcon _notifyIcon;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _statusItem;
    private readonly ToolStripMenuItem _hotkeyNoticeItem;
    private readonly ToolStripMenuItem _downloadDirItem;
    private readonly ToolStripMenuItem _mainShellItem;
    private readonly ToolStripMenuItem _sendToToggleItem;
    private readonly ToolStripMenuItem _contextMenuToggleItem;

    private Icon? _currentIcon;
    private SendPickerForm? _activePicker;
    private readonly Action<Uri>? _loginBrowserOverride;
    private LoginForm? _activeLogin;
    private string? _hotkeyConflictMessage;

    private readonly bool _systemIntegrationEnabled;

    /// <param name="systemIntegrationEnabled">
    /// False for an isolated (test/portable) data directory: the per-user Windows integration (Send To shortcut,
    /// HKCU context menu, global hotkey) is neither migrated, registered nor toggled, so such a run never
    /// changes the user's real setup.
    /// </param>
    public TrayApplicationController(
        IConfigStore configStore,
        OrangeHubHttpClient http,
        DropCoordinator coordinator,
        MainShellHost shellHost,
        bool systemIntegrationEnabled = true,
        Action<Uri>? loginBrowserOverride = null)
    {
        _systemIntegrationEnabled = systemIntegrationEnabled;
        _loginBrowserOverride = loginBrowserOverride;
        _configStore = configStore ?? throw new ArgumentNullException(nameof(configStore));
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _coordinator = coordinator ?? throw new ArgumentNullException(nameof(coordinator));
        _shellHost = shellHost ?? throw new ArgumentNullException(nameof(shellHost));
        _uiSync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

        _menu = new ContextMenuStrip();

        _statusItem = new ToolStripMenuItem("Mikan Hub · 正在初始化…") { Enabled = false };
        _menu.Items.Add(_statusItem);

        _hotkeyNoticeItem = new ToolStripMenuItem(string.Empty) { Enabled = false, Visible = false };
        _menu.Items.Add(_hotkeyNoticeItem);

        // Phase 2+ full desktop shell slot — hidden in Phase 1 when no surface module is registered
        _mainShellItem = new ToolStripMenuItem(_shellHost.MainSurfaceTitle, null, (_, _) => RunOnUi(ShowMainShell))
        {
            Visible = _shellHost.HasMainSurface
        };
        _menu.Items.Add(_mainShellItem);
        _menu.Items.Add(new ToolStripSeparator());

        _menu.Items.Add("小橘传书：发送剪贴板 (Ctrl+Alt+V)", null, (_, _) => RunOnUi(OpenSendPickerWithClipboard));
        _menu.Items.Add("小橘传书：选择文件发送…", null, (_, _) => RunOnUi(OpenFilePickerAndSend));
        _downloadDirItem = new ToolStripMenuItem(DownloadMenuText(), null, (_, _) => OpenDownloadDirectory());
        _menu.Items.Add(_downloadDirItem);
        _menu.Items.Add(new ToolStripSeparator());

        var integrationMenu = new ToolStripMenuItem(_systemIntegrationEnabled
            ? "系统右键集成（免管理员）"
            : "系统右键集成（隔离数据目录下已停用）")
        {
            Enabled = _systemIntegrationEnabled,
        };
        _sendToToggleItem = new ToolStripMenuItem(string.Empty, null, (_, _) => ToggleSendToShortcut());
        _contextMenuToggleItem = new ToolStripMenuItem(string.Empty, null, (_, _) => ToggleContextMenu());
        integrationMenu.DropDownItems.Add(_sendToToggleItem);
        integrationMenu.DropDownItems.Add(_contextMenuToggleItem);
        _menu.Items.Add(integrationMenu);

        var accountMenu = new ToolStripMenuItem("账号与服务器");
        accountMenu.DropDownItems.Add("登录 / 切换服务器…", null, (_, _) => RunOnUi(() => OpenLoginWindow()));
        accountMenu.DropDownItems.Add("退出登录（清除本地凭据）", null, async (_, _) => await LogoutAsync());
        _menu.Items.Add(accountMenu);

        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add("退出 Mikan Hub", null, async (_, _) => await ExitApplicationAsync());

        _menu.Opening += (_, _) => RefreshMenuState();

        _notifyIcon = new NotifyIcon
        {
            ContextMenuStrip = _menu,
            Visible = true
        };
        _notifyIcon.DoubleClick += (_, _) => RunOnUi(OnTrayDoubleClick);

        _hotkeyManager = new GlobalHotkeyManager();
        _hotkeyManager.HotkeyPressed += () => RunOnUi(OpenSendPickerWithClipboard);

        _coordinator.ConnectionStateChanged += state => RunOnUi(() => ApplyConnectionState(state));
        _coordinator.IncomingDropReady += notification => RunOnUi(() => new NativeNotificationToast(notification).Show());
        _coordinator.NonFatalWarning += msg => RunOnUi(() => ShowBalloon("小橘传书", msg, ToolTipIcon.Warning));
        _coordinator.AuthenticationExpired += cleanupWarning => RunOnUi(() => HandleAuthenticationExpired(cleanupWarning));
        if (_configStore is JsonConfigStore jsonConfigStore)
        {
            jsonConfigStore.LoadWarning += msg => RunOnUi(() => ShowBalloon("Mikan Hub", msg, ToolTipIcon.Warning));
        }
        _coordinator.DeviceRemoved += _ => RunOnUi(() =>
        {
            ApplyConnectionState(DropConnectionState.DeviceRemoved);
            ShowBalloon("小橘传书", "本机已在其他端被移除，停止自动重连。如需继续使用请重新登录。", ToolTipIcon.Warning);
        });

        ApplyConnectionState(_http.HasSessionCookies ? DropConnectionState.Connecting : DropConnectionState.Unauthenticated);
    }

    public async Task InitializeAsync(string[]? initialSendFiles = null, string? initialRoute = null)
    {
        try
        {
            var loadResult = _configStore.LoadDetailed();
            var cfg = loadResult.Config;

            if (loadResult.Status == ConfigLoadStatus.Corrupted && !string.IsNullOrWhiteSpace(loadResult.WarningMessage))
            {
                RunOnUi(() => ShowBalloon("Mikan Hub", loadResult.WarningMessage, ToolTipIcon.Warning));
            }

            if (_systemIntegrationEnabled)
            {
                // 改名升级：已启用的「发送到」/右键菜单若仍指向旧版 exe，就地改指向当前程序
                foreach (var warning in SendToIntegrator.RefreshStaleRegistrations())
                {
                    RunOnUi(() => ShowBalloon("小橘传书", warning, ToolTipIcon.Warning));
                }
            }

            // P2-04: Never ignore global hotkey registration conflicts
            if (!_systemIntegrationEnabled)
            {
                _hotkeyConflictMessage = "隔离数据目录：未注册全局快捷键与系统右键集成";
            }
            else if (!_hotkeyManager.TryRegister(cfg.HotkeyModifiers, cfg.HotkeyVirtualKey))
            {
                _hotkeyConflictMessage = "提示：快捷键 Ctrl+Alt+V 已被其他程序占用，可使用托盘菜单或右键「发送到 → 小橘传书」";
                RunOnUi(() => ShowBalloon("小橘传书", _hotkeyConflictMessage, ToolTipIcon.Warning));
            }

            if (initialSendFiles is { Length: > 0 })
            {
                EnqueuePendingFiles(initialSendFiles);
            }

            if (_http.HasSessionCookies && !string.IsNullOrWhiteSpace(cfg.ServerUrl))
            {
                await StartAuthenticatedServicesAsync();
                var queued = DrainPendingFiles();
                if (queued.Length > 0)
                {
                    RunOnUi(() => OpenSendPickerForFiles(queued));
                }
                else if (initialRoute is not null)
                {
                    RunOnUi(() => _ = OpenMainShellAsync(initialRoute));
                }
            }
            else
            {
                ApplyConnectionState(DropConnectionState.Unauthenticated);
                var notice = _http.LastSessionLoadStatus == SessionLoadStatus.CorruptedOrUnreadable
                    ? _http.LastSessionLoadError
                    : null;
                RunOnUi(() => OpenLoginWindow(initialNotice: notice));
            }
        }
        catch (Exception ex)
        {
            RunOnUi(() => ShowBalloon("Mikan Hub", $"初始化失败：{ex.Message}", ToolTipIcon.Error));
        }
    }

    public void HandleIpcCommand(IpcCommand command)
    {
        RunOnUi(() =>
        {
            if (RefusedWhileSigningOut())
            {
                return;
            }

            if (string.Equals(command.Action, "send", StringComparison.OrdinalIgnoreCase) && command.Paths.Length > 0)
            {
                // 文件与文件夹都转给选择器（文件夹在发送时自动打包成 .zip）；找不到的路径也交给选择器如实列出
                var existing = command.Paths.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
                if (existing.Length > 0)
                {
                    if (_http.HasSessionCookies)
                    {
                        OpenSendPickerForFiles(existing);
                    }
                    else
                    {
                        // P2-05: Queue incoming files even when LoginForm is already open
                        EnqueuePendingFiles(existing);
                        OpenLoginWindow();
                    }
                    return;
                }
            }

            if (string.Equals(command.Action, "open", StringComparison.OrdinalIgnoreCase))
            {
                _ = OpenMainShellAsync(command.Paths.FirstOrDefault() ?? "/");
                return;
            }

            // A second launch without arguments brings the main window to the front.
            if (_shellHost.HasMainSurface)
            {
                ShowMainShell();
                return;
            }

            if (_http.HasSessionCookies) OpenSendPickerWithClipboard();
            else OpenLoginWindow();
        });
    }

    private void OnTrayDoubleClick()
    {
        if (RefusedWhileSigningOut())
        {
            return;
        }

        if (_shellHost.HasMainSurface)
        {
            ShowMainShell();
            return;
        }

        if (_http.HasSessionCookies) OpenSendPickerWithClipboard();
        else OpenLoginWindow();
    }

    /// <summary>Shows the main window as the user left it, or opens the Hub home page the first time.</summary>
    private void ShowMainShell()
    {
        if (RefusedWhileSigningOut())
        {
            return;
        }

        if (_http.HasSessionCookies && _shellHost.TryActivateMainSurface())
        {
            return;
        }

        _ = OpenMainShellAsync("/");
    }

    /// <summary>Opens the main window at <paramref name="route"/>; signed-out users get the login window instead.</summary>
    private async Task OpenMainShellAsync(string route)
    {
        if (!_shellHost.HasMainSurface || RefusedWhileSigningOut())
        {
            return;
        }

        if (!_http.HasSessionCookies)
        {
            OpenLoginWindow();
            return;
        }

        try
        {
            await _shellHost.OpenMainShellAsync(route);
        }
        catch (Exception ex)
        {
            ShowBalloon("Mikan Hub", $"打开主界面失败：{ex.Message}", ToolTipIcon.Error);
        }
    }

    private bool _exiting;

    /// <summary>Tray exit: the main window flushes its session state while the message loop still runs.</summary>
    private async Task ExitApplicationAsync()
    {
        if (_exiting)
        {
            return;
        }

        _exiting = true;
        if (!ConfirmEndedSessionDeleted())
        {
            // The user cancelled the exit in the local-credentials prompt: keep running.
            _exiting = false;
            return;
        }

        try
        {
            if (!await _shellHost.ShutdownMainSurfaceAsync())
            {
                // The user cancelled the exit in the main window's sync prompt: keep running.
                _exiting = false;
                return;
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show($"关闭主界面时出错：{ex.Message}", "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        ExitThread();
    }

    /// <summary>
    /// Exit reads whether the DPAPI file of an ended session (a sign-out, also one still waiting for the server, or an
    /// expired session) is still owed a delete (review R5-06): it is retried now, without waiting for the server;
    /// if it still fails, the user chooses to retry, exit anyway (the next start would restore that session) or
    /// cancel the exit. Closing the prompt cancels the exit. True when the exit may go on.
    /// </summary>
    private bool ConfirmEndedSessionDeleted()
    {
        while (_http.RetryPendingStoreClear() is { } error)
        {
            var retry = new TaskDialogButton("重试");
            var exit = new TaskDialogButton("仍然退出");
            var cancel = new TaskDialogButton("取消退出");
            var page = new TaskDialogPage
            {
                Caption = "Mikan Hub",
                Heading = "已退出的登录凭据未能从本机删除",
                Text = $"删除本机加密保存的登录凭据失败：{error.Message}\n\n仍然退出时，下次启动 Mikan Hub 会恢复这次已经退出的登录。",
                Icon = TaskDialogIcon.Warning,
                AllowCancel = true,
                Buttons = { retry, exit, cancel },
                DefaultButton = retry,
            };
            var clicked = TaskDialog.ShowDialog(page, TaskDialogStartupLocation.CenterScreen);
            if (clicked == exit)
            {
                return true;
            }

            if (clicked != retry)
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>The main window asked for 小橘传书: open the native send window (never the web /drop page).</summary>
    public void HandleNativeDropRequested() => RunOnUi(() =>
    {
        if (RefusedWhileSigningOut())
        {
            return;
        }

        if (!_http.HasSessionCookies)
        {
            OpenLoginWindow();
            return;
        }

        ShowSendPicker(new DropPayload(DropPayloadKind.Empty));
    });

    private async Task StartAuthenticatedServicesAsync()
    {
        await _coordinator.StartAsync();
        if (_shellHost.BackgroundWorkers.Count > 0)
        {
            try
            {
                await _shellHost.StartBackgroundWorkersAsync();
            }
            catch (Exception ex)
            {
                RunOnUi(() => ShowBalloon("Mikan Hub", $"启动后台扩展服务失败：{ex.Message}", ToolTipIcon.Warning));
            }
        }
    }

    /// <summary>
    /// The main window's page signed out and the DPAPI session was cleared, leaving the tray at
    /// <paramref name="epochAfterClear"/>. If the tray has moved on since (a new sign-in), that newer session is
    /// left alone.
    /// </summary>
    public void HandleWebSignedOut(long epochAfterClear)
    {
        RunOnUi(async () =>
        {
            if (_http.GetSessionState().Epoch != epochAfterClear)
            {
                return;
            }

            if (_activePicker is not null && !_activePicker.IsDisposed)
            {
                _activePicker.Close();
                _activePicker = null;
            }

            try
            {
                await _coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));
                await StopBackgroundWorkersSafelyAsync();
                ApplyConnectionState(DropConnectionState.Unauthenticated);
                _shellHost.NotifyTraySignedOut();
                ShowBalloon("Mikan Hub", "已在主界面退出登录，本机登录凭据已同步清除。", ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                ApplyConnectionState(DropConnectionState.Unauthenticated);
                ShowBalloon("Mikan Hub", $"主界面已退出登录，但停止托盘服务时出错：{ex.Message}", ToolTipIcon.Error);
            }
        });
    }

    /// <summary>Shows a problem reported by the main window.</summary>
    public void ShowMainWindowWarning(string message) =>
        RunOnUi(() => ShowBalloon("Mikan Hub", message, ToolTipIcon.Warning));

    private void HandleAuthenticationExpired(string? cleanupWarning)
    {
        _ = StopBackgroundWorkersSafelyAsync();
        _shellHost.NotifyTraySignedOut();
        ApplyConnectionState(DropConnectionState.Unauthenticated);
        if (_activePicker is not null && !_activePicker.IsDisposed)
        {
            _activePicker.Close();
        }
        var msg = string.IsNullOrWhiteSpace(cleanupWarning)
            ? "登录状态已失效，请重新登录 Mikan Hub。"
            : cleanupWarning;
        ShowBalloon("Mikan Hub", msg, ToolTipIcon.Warning);
    }

    private async Task StopBackgroundWorkersSafelyAsync()
    {
        try
        {
            await _shellHost.StopBackgroundWorkersAsync();
        }
        catch (Exception ex)
        {
            RunOnUi(() => ShowBalloon("Mikan Hub", $"停止后台扩展服务失败：{ex.Message}", ToolTipIcon.Warning));
        }
    }

    private void RefreshMenuState()
    {
        _mainShellItem.Visible = _shellHost.HasMainSurface;
        _mainShellItem.Text = _shellHost.MainSurfaceTitle;

        _hotkeyNoticeItem.Visible = !string.IsNullOrWhiteSpace(_hotkeyConflictMessage);
        _hotkeyNoticeItem.Text = _hotkeyConflictMessage ?? string.Empty;
        _downloadDirItem.Text = DownloadMenuText();

        if (!_systemIntegrationEnabled)
        {
            _sendToToggleItem.Text = "（隔离数据目录下不可用）";
            _contextMenuToggleItem.Text = "（隔离数据目录下不可用）";
            return;
        }

        _sendToToggleItem.Text = SendToIntegrator.IsSendToRegistered()
            ? "✓ 已注册「发送到 → 小橘传书」（点击移除）"
            : "注册「发送到 → 小橘传书」快捷方式";

        _contextMenuToggleItem.Text = SendToIntegrator.IsContextMenuRegistered()
            ? "✓ 已注册右键菜单「通过小橘传书发送」（点击移除）"
            : "注册文件右键菜单「通过小橘传书发送」";
    }

    private void ApplyConnectionState(DropConnectionState state)
    {
        var (statusText, tooltip) = state switch
        {
            DropConnectionState.Connected => ("Mikan Hub · 小橘传书（已连接）", "Mikan Hub · 小橘传书（在线实时接收中）"),
            DropConnectionState.Connecting => ("Mikan Hub · 小橘传书（连接中…）", "Mikan Hub · 小橘传书（正在连接）"),
            DropConnectionState.Reconnecting => ("Mikan Hub · 小橘传书（断线重连中…）", "Mikan Hub · 小橘传书（断线重连中）"),
            DropConnectionState.DeviceRemoved => ("Mikan Hub · 本机已被移除", "Mikan Hub · 本机已被移除，请重新登录"),
            _ => ("Mikan Hub · 未登录", "Mikan Hub · 点击登录家庭中心")
        };

        _statusItem.Text = statusText;
        _notifyIcon.Text = tooltip.Length > 63 ? tooltip[..63] : tooltip;

        var nextIcon = TrayIconFactory.CreateStatusIcon(state);
        _notifyIcon.Icon = nextIcon;
        _currentIcon?.Dispose();
        _currentIcon = nextIcon;
    }

    private void OpenSendPickerWithClipboard()
    {
        if (!_http.HasSessionCookies) { OpenLoginWindow(); return; }
        ShowSendPicker(ClipboardInspector.ReadCurrentClipboard());
    }

    private void OpenSendPickerForFiles(string[] files)
    {
        if (!_http.HasSessionCookies)
        {
            EnqueuePendingFiles(files);
            OpenLoginWindow();
            return;
        }
        ShowSendPicker(new DropPayload(DropPayloadKind.Files, FilePaths: files));
    }

    private void OpenFilePickerAndSend()
    {
        if (RefusedWhileSigningOut())
        {
            return;
        }

        if (!_http.HasSessionCookies) { OpenLoginWindow(); return; }
        using var dlg = new OpenFileDialog
        {
            Title = "小橘传书 · 选择要发送的文件（单文件 ≤ 50 MB）",
            Multiselect = true
        };
        if (dlg.ShowDialog() == DialogResult.OK && dlg.FileNames.Length > 0)
        {
            ShowSendPicker(new DropPayload(DropPayloadKind.Files, FilePaths: dlg.FileNames));
        }
    }

    private void ShowSendPicker(DropPayload payload)
    {
        if (RefusedWhileSigningOut())
        {
            return;
        }

        if (_activePicker is not null && !_activePicker.IsDisposed)
        {
            _activePicker.Close();
            _activePicker = null;
        }

        var picker = new SendPickerForm(_configStore, _coordinator, payload);
        _activePicker = picker;
        picker.FormClosed += (_, _) =>
        {
            if (ReferenceEquals(_activePicker, picker)) _activePicker = null;
        };
        picker.Show();
        picker.Activate();
    }

    private void OpenLoginWindow(string? initialNotice = null)
    {
        if (RefusedWhileSigningOut())
        {
            return;
        }

        if (_activeLogin is not null && !_activeLogin.IsDisposed)
        {
            _activeLogin.Activate();
            return;
        }

        var form = new LoginForm(_configStore, _http, demoMode: false, initialNotice: initialNotice, openBrowser: _loginBrowserOverride);
        _activeLogin = form;
        form.FormClosed += async (_, _) =>
        {
            if (ReferenceEquals(_activeLogin, form)) _activeLogin = null;
            if (!form.LoginSucceeded && !_http.HasSessionCookies)
            {
                // E.g. the server was switched (which clears the tray session) and the sign-in was cancelled.
                _shellHost.NotifyTraySignedOut();
            }

            if (form.LoginSucceeded)
            {
                // A new sign-in replaces the previous session: the main window must not keep the old one.
                _shellHost.NotifyTraySignedOut();
                try
                {
                    // P1-05 & P2-07: Start both coordinator and registered background workers on first login
                    await StartAuthenticatedServicesAsync();
                    var queued = DrainPendingFiles();
                    if (queued.Length > 0)
                    {
                        RunOnUi(() => OpenSendPickerForFiles(queued));
                    }
                }
                catch (Exception ex)
                {
                    RunOnUi(() => ShowBalloon("Mikan Hub", $"登录后启动服务失败：{ex.Message}", ToolTipIcon.Error));
                }
            }
        };
        form.Show();
        form.Activate();
    }

    private bool _signingOut;

    /// <summary>
    /// During a tray sign-out every entry point (main window, send window, login, IPC, hotkey) is refused with a
    /// message, so nothing can reopen or use the session that is being signed out.
    /// </summary>
    private bool RefusedWhileSigningOut()
    {
        if (!_signingOut)
        {
            return false;
        }

        ShowBalloon("Mikan Hub", "正在退出登录，请稍候再试。", ToolTipIcon.Info);
        return true;
    }

    private async Task LogoutAsync()
    {
        if (_signingOut)
        {
            return;
        }

        // The session becomes unusable locally first (new epoch, no cookies published): the main window's page
        // session ends at this commit, and nothing can reopen it while the remote revoke runs.
        _signingOut = true;
        // One ticket for the whole sign-out (review R4-06); the DPAPI file is deleted here, before any wait.
        var ticket = _http.BeginSignOut();
        try
        {
            // P1-07: Synchronously close any open SendPickerForm (cancelling its send CTS) BEFORE stopping coordinator.
            // A sign-in already in progress is cancelled too (closing the login window cancels its polling); the
            // client refuses to commit a sign-in until this sign-out has ended.
            RunOnUiSync(() =>
            {
                if (_activePicker is not null && !_activePicker.IsDisposed)
                {
                    _activePicker.Close();
                    _activePicker = null;
                }

                if (_activeLogin is not null && !_activeLogin.IsDisposed)
                {
                    _activeLogin.Close();
                    _activeLogin = null;
                }
            });
            ResetMainWindowAfterSignOut();

            await _coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));
            await StopBackgroundWorkersSafelyAsync();

            try
            {
                var auth = new DesktopAuthClient(_http);
                await auth.LogoutAsync(ticket);
                RunOnUi(() =>
                {
                    ApplyConnectionState(DropConnectionState.Unauthenticated);
                    ShowBalloon("Mikan Hub", "已退出登录并清除本地加密会话。", ToolTipIcon.Info);
                });
            }
            catch (Exception ex)
            {
                // P1-04: Never report logout succeeded when local DPAPI file removal failed
                RunOnUi(() =>
                {
                    ApplyConnectionState(DropConnectionState.Unauthenticated);
                    ShowBalloon("Mikan Hub", $"退出登录时清理本地凭据文件失败：{ex.Message}", ToolTipIcon.Error);
                });
            }
        }
        finally
        {
            // Success or failure, the main window is reset again for the final session version.
            ResetMainWindowAfterSignOut();
            _signingOut = false;
        }
    }

    private void ResetMainWindowAfterSignOut() => RunOnUiSync(() =>
    {
        try
        {
            _shellHost.NotifyTraySignedOut();
        }
        catch (Exception ex)
        {
            ShowBalloon("Mikan Hub", $"清除主界面登录状态失败：{ex.Message}", ToolTipIcon.Error);
        }
    });

    // 显示实际收件目录：老配置仍可能是 下载\OrangeHub 或自定义目录
    private string DownloadMenuText()
    {
        try
        {
            return $"打开收件目录 ({ShellPaths.DescribeDirectory(_configStore.Load().DownloadDirectory)})";
        }
        catch
        {
            return "打开收件目录";
        }
    }

    private void OpenDownloadDirectory()
    {
        try
        {
            var dir = _configStore.Load().DownloadDirectory;
            Directory.CreateDirectory(dir);
            Process.Start(new ProcessStartInfo { FileName = dir, UseShellExecute = true });
        }
        catch (Exception ex)
        {
            ShowBalloon("小橘传书", $"无法打开收件目录：{ex.Message}", ToolTipIcon.Error);
        }
    }

    private void ToggleSendToShortcut()
    {
        if (!_systemIntegrationEnabled)
        {
            return;
        }

        try
        {
            if (SendToIntegrator.IsSendToRegistered())
            {
                SendToIntegrator.UnregisterSendTo();
                ShowBalloon("小橘传书", "已移除文件资源管理器「发送到 → 小橘传书」快捷方式。", ToolTipIcon.Info);
            }
            else
            {
                SendToIntegrator.RegisterSendTo();
                ShowBalloon("小橘传书", "已添加「发送到 → 小橘传书」，在任意文件上右键即可使用。", ToolTipIcon.Info);
            }
        }
        catch (Exception ex)
        {
            ShowBalloon("小橘传书", $"操作失败：{ex.Message}", ToolTipIcon.Error);
        }
    }

    private void ToggleContextMenu()
    {
        if (!_systemIntegrationEnabled)
        {
            return;
        }

        try
        {
            if (SendToIntegrator.IsContextMenuRegistered())
            {
                SendToIntegrator.UnregisterContextMenu();
                ShowBalloon("小橘传书", "已移除用户级右键菜单「通过小橘传书发送」。", ToolTipIcon.Info);
            }
            else
            {
                SendToIntegrator.RegisterContextMenu();
                ShowBalloon("小橘传书", "已添加用户级右键菜单「通过小橘传书发送」（免管理员权限）。", ToolTipIcon.Info);
            }
        }
        catch (Exception ex)
        {
            ShowBalloon("小橘传书", $"操作失败：{ex.Message}", ToolTipIcon.Error);
        }
    }

    private void EnqueuePendingFiles(IEnumerable<string> paths)
    {
        lock (_pendingSendFilesQueue)
        {
            foreach (var p in paths)
            {
                // 找不到的路径同样排队，由选择窗口列为失败而不是悄悄丢掉
                if (!string.IsNullOrWhiteSpace(p) &&
                    !_pendingSendFilesQueue.Contains(p, StringComparer.OrdinalIgnoreCase))
                {
                    _pendingSendFilesQueue.Add(p);
                }
            }
        }
    }

    private string[] DrainPendingFiles()
    {
        lock (_pendingSendFilesQueue)
        {
            if (_pendingSendFilesQueue.Count == 0) return Array.Empty<string>();
            var copy = _pendingSendFilesQueue.ToArray();
            _pendingSendFilesQueue.Clear();
            return copy;
        }
    }

    private void ShowBalloon(string title, string text, ToolTipIcon icon)
    {
        try
        {
            _notifyIcon.ShowBalloonTip(4000, title, text, icon);
        }
        catch
        {
            // NotifyIcon may already be disposed during shutdown
        }
    }

    // ---- E2E hooks (used only by E2eTestHooks, on the UI thread) ----

    internal bool E2eClickMenuItem(string text)
    {
        var item = FindMenuItem(_menu.Items, text);
        if (item is null)
        {
            return false;
        }

        RefreshMenuState();
        item.PerformClick();
        return true;
    }

    internal void E2eDoubleClick() => OnTrayDoubleClick();

    internal bool E2eClickLogin() => _activeLogin is { IsDisposed: false } login && login.E2eClickAuthorize();

    internal bool E2eClickPickerTarget(string title) =>
        _activePicker is { IsDisposed: false } picker && picker.E2eClickTarget(title);

    internal void E2eShowMenu()
    {
        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 800);
        _menu.Show(new Point(area.Right - 24, area.Bottom - 24), ToolStripDropDownDirection.AboveLeft);
    }

    internal void E2eHideMenu() => _menu.Close();

    internal (bool IconVisible, string Status, string Tooltip, IReadOnlyList<string>? PickerTargets, bool SigningOut) E2eTrayState() =>
        (_notifyIcon.Visible, _statusItem.Text ?? string.Empty, _notifyIcon.Text ?? string.Empty,
            _activePicker is { IsDisposed: false, Visible: true } picker ? picker.E2eTargetTitles : null, _signingOut);

    private static ToolStripMenuItem? FindMenuItem(ToolStripItemCollection items, string text)
    {
        foreach (ToolStripItem item in items)
        {
            if (item is not ToolStripMenuItem menuItem)
            {
                continue;
            }

            if (string.Equals(menuItem.Text, text, StringComparison.Ordinal))
            {
                return menuItem;
            }

            var nested = FindMenuItem(menuItem.DropDownItems, text);
            if (nested is not null)
            {
                return nested;
            }
        }

        return null;
    }

    private void RunOnUi(Action action) => _uiSync.Post(_ => action(), null);

    private void RunOnUiSync(Action action)
    {
        if (ReferenceEquals(SynchronizationContext.Current, _uiSync))
        {
            action();
        }
        else
        {
            _uiSync.Send(_ => action(), null);
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _hotkeyManager.Dispose();
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _currentIcon?.Dispose();
            _menu.Dispose();
        }
        base.Dispose(disposing);
    }
}
