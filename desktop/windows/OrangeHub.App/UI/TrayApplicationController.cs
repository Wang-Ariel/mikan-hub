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

namespace OrangeHub.App.UI;

public sealed class TrayApplicationController : ApplicationContext
{
    private readonly IConfigStore _configStore;
    private readonly OrangeHubHttpClient _http;
    private readonly DropCoordinator _coordinator;
    private readonly MainShellHost _shellHost;
    private readonly GlobalHotkeyManager _hotkeyManager;
    private readonly SynchronizationContext _uiSync;

    private readonly NotifyIcon _notifyIcon;
    private readonly ContextMenuStrip _menu;
    private readonly ToolStripMenuItem _statusItem;
    private readonly ToolStripMenuItem _mainShellItem;
    private readonly ToolStripMenuItem _sendToToggleItem;
    private readonly ToolStripMenuItem _contextMenuToggleItem;

    private Icon? _currentIcon;
    private SendPickerForm? _activePicker;
    private LoginForm? _activeLogin;

    public TrayApplicationController(
        IConfigStore configStore,
        OrangeHubHttpClient http,
        DropCoordinator coordinator,
        MainShellHost shellHost)
    {
        _configStore = configStore ?? throw new ArgumentNullException(nameof(configStore));
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _coordinator = coordinator ?? throw new ArgumentNullException(nameof(coordinator));
        _shellHost = shellHost ?? throw new ArgumentNullException(nameof(shellHost));
        _uiSync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

        _menu = new ContextMenuStrip();

        _statusItem = new ToolStripMenuItem("Orange Hub · 正在初始化…") { Enabled = false };
        _menu.Items.Add(_statusItem);

        // Phase 2+ full desktop shell slot — hidden in Phase 1 when no surface module is registered
        _mainShellItem = new ToolStripMenuItem(_shellHost.MainSurfaceTitle, null, async (_, _) =>
        {
            if (_shellHost.HasMainSurface)
            {
                await _shellHost.OpenMainShellAsync("/");
            }
        })
        {
            Visible = _shellHost.HasMainSurface
        };
        _menu.Items.Add(_mainShellItem);
        _menu.Items.Add(new ToolStripSeparator());

        _menu.Items.Add("小橘传书：发送剪贴板 (Ctrl+Alt+V)", null, (_, _) => RunOnUi(OpenSendPickerWithClipboard));
        _menu.Items.Add("小橘传书：选择文件发送…", null, (_, _) => RunOnUi(OpenFilePickerAndSend));
        _menu.Items.Add("打开收件目录 (下载\\OrangeHub)", null, (_, _) => OpenDownloadDirectory());
        _menu.Items.Add(new ToolStripSeparator());

        var integrationMenu = new ToolStripMenuItem("系统右键集成（免管理员）");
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
        _menu.Items.Add("退出 Orange Hub", null, (_, _) => ExitThread());

        _menu.Opening += (_, _) => RefreshMenuState();

        _notifyIcon = new NotifyIcon
        {
            ContextMenuStrip = _menu,
            Visible = true
        };
        _notifyIcon.DoubleClick += (_, _) => RunOnUi(() =>
        {
            if (_http.HasSessionCookies) OpenSendPickerWithClipboard();
            else OpenLoginWindow();
        });

        _hotkeyManager = new GlobalHotkeyManager();
        _hotkeyManager.HotkeyPressed += () => RunOnUi(OpenSendPickerWithClipboard);

        _coordinator.ConnectionStateChanged += state => RunOnUi(() => ApplyConnectionState(state));
        _coordinator.IncomingDropReady += notification => RunOnUi(() => new NativeNotificationToast(notification).Show());
        _coordinator.DeviceRemoved += _ => RunOnUi(() =>
        {
            ApplyConnectionState(DropConnectionState.DeviceRemoved);
            _notifyIcon.ShowBalloonTip(5000, "小橘传书", "本机已在其他端被移除，停止自动重连。如需继续使用请重新登录。", ToolTipIcon.Warning);
        });

        ApplyConnectionState(_http.HasSessionCookies ? DropConnectionState.Connecting : DropConnectionState.Unauthenticated);
    }

    public async Task InitializeAsync(string[]? initialSendFiles = null)
    {
        var cfg = _configStore.Load();
        _hotkeyManager.TryRegister(cfg.HotkeyModifiers, cfg.HotkeyVirtualKey);

        if (_http.HasSessionCookies && !string.IsNullOrWhiteSpace(cfg.ServerUrl))
        {
            await _coordinator.StartAsync();
            if (_shellHost.BackgroundWorkers.Count > 0)
            {
                await _shellHost.StartBackgroundWorkersAsync();
            }

            if (initialSendFiles is { Length: > 0 })
            {
                RunOnUi(() => OpenSendPickerForFiles(initialSendFiles));
            }
        }
        else
        {
            ApplyConnectionState(DropConnectionState.Unauthenticated);
            RunOnUi(() => OpenLoginWindow(pendingSendFiles: initialSendFiles));
        }
    }

    public void HandleIpcCommand(IpcCommand command)
    {
        RunOnUi(() =>
        {
            if (string.Equals(command.Action, "send", StringComparison.OrdinalIgnoreCase) && command.Paths.Length > 0)
            {
                var existing = command.Paths.Where(File.Exists).ToArray();
                if (existing.Length > 0)
                {
                    if (_http.HasSessionCookies) OpenSendPickerForFiles(existing);
                    else OpenLoginWindow(pendingSendFiles: existing);
                    return;
                }
            }

            if (_http.HasSessionCookies) OpenSendPickerWithClipboard();
            else OpenLoginWindow();
        });
    }

    private void RefreshMenuState()
    {
        _mainShellItem.Visible = _shellHost.HasMainSurface;
        _mainShellItem.Text = _shellHost.MainSurfaceTitle;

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
            DropConnectionState.Connected => ("Orange Hub · 小橘传书（已连接）", "Orange Hub · 小橘传书（在线实时接收中）"),
            DropConnectionState.Connecting => ("Orange Hub · 小橘传书（连接中…）", "Orange Hub · 小橘传书（正在连接）"),
            DropConnectionState.Reconnecting => ("Orange Hub · 小橘传书（断线重连中…）", "Orange Hub · 小橘传书（断线重连中）"),
            DropConnectionState.DeviceRemoved => ("Orange Hub · 本机已被移除", "Orange Hub · 本机已被移除，请重新登录"),
            _ => ("Orange Hub · 未登录", "Orange Hub · 点击登录家庭中心")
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
        if (!_http.HasSessionCookies) { OpenLoginWindow(pendingSendFiles: files); return; }
        ShowSendPicker(new DropPayload(DropPayloadKind.Files, FilePaths: files));
    }

    private void OpenFilePickerAndSend()
    {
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

    private void OpenLoginWindow(string[]? pendingSendFiles = null)
    {
        if (_activeLogin is not null && !_activeLogin.IsDisposed)
        {
            _activeLogin.Activate();
            return;
        }

        var form = new LoginForm(_configStore, _http);
        _activeLogin = form;
        form.FormClosed += async (_, _) =>
        {
            if (ReferenceEquals(_activeLogin, form)) _activeLogin = null;
            if (form.LoginSucceeded)
            {
                await _coordinator.StartAsync();
                if (pendingSendFiles is { Length: > 0 })
                {
                    RunOnUi(() => OpenSendPickerForFiles(pendingSendFiles));
                }
            }
        };
        form.Show();
        form.Activate();
    }

    private async Task LogoutAsync()
    {
        _coordinator.Stop();
        var auth = new DesktopAuthClient(_http);
        await auth.LogoutAsync();
        RunOnUi(() =>
        {
            ApplyConnectionState(DropConnectionState.Unauthenticated);
            _notifyIcon.ShowBalloonTip(3000, "Orange Hub", "已退出登录并清除本地 DPAPI 加密会话。", ToolTipIcon.Info);
        });
    }

    private void OpenDownloadDirectory()
    {
        try
        {
            var dir = _configStore.Load().DownloadDirectory;
            Directory.CreateDirectory(dir);
            Process.Start(new ProcessStartInfo { FileName = dir, UseShellExecute = true });
        }
        catch { }
    }

    private void ToggleSendToShortcut()
    {
        try
        {
            if (SendToIntegrator.IsSendToRegistered())
            {
                SendToIntegrator.UnregisterSendTo();
                _notifyIcon.ShowBalloonTip(3000, "小橘传书", "已移除文件资源管理器「发送到 → 小橘传书」快捷方式。", ToolTipIcon.Info);
            }
            else
            {
                SendToIntegrator.RegisterSendTo();
                _notifyIcon.ShowBalloonTip(3000, "小橘传书", "已添加「发送到 → 小橘传书」，在任意文件上右键即可使用。", ToolTipIcon.Info);
            }
        }
        catch (Exception ex)
        {
            _notifyIcon.ShowBalloonTip(4000, "小橘传书", $"操作失败：{ex.Message}", ToolTipIcon.Error);
        }
    }

    private void ToggleContextMenu()
    {
        try
        {
            if (SendToIntegrator.IsContextMenuRegistered())
            {
                SendToIntegrator.UnregisterContextMenu();
                _notifyIcon.ShowBalloonTip(3000, "小橘传书", "已移除用户级右键菜单「通过小橘传书发送」。", ToolTipIcon.Info);
            }
            else
            {
                SendToIntegrator.RegisterContextMenu();
                _notifyIcon.ShowBalloonTip(3000, "小橘传书", "已添加用户级右键菜单「通过小橘传书发送」（免管理员权限）。", ToolTipIcon.Info);
            }
        }
        catch (Exception ex)
        {
            _notifyIcon.ShowBalloonTip(4000, "小橘传书", $"操作失败：{ex.Message}", ToolTipIcon.Error);
        }
    }

    private void RunOnUi(Action action) => _uiSync.Post(_ => action(), null);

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
