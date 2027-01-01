using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;
using OrangeHub.App.Native;
using OrangeHub.Core.Auth;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;

namespace OrangeHub.App.UI;

public sealed class LoginForm : Form
{
    private readonly IConfigStore _configStore;
    private readonly OrangeHubHttpClient _http;
    private readonly DesktopAuthClient _authClient;
    private readonly bool _demoMode;
    private readonly Icon _windowIcon;

    private readonly TextBox _serverUrlBox;
    private readonly TextBox _deviceNameBox;
    private readonly ModernButton _authorizeBtn;
    private readonly ModernButton _closeBtn;
    private readonly RoundedPanel _statusPanel;
    private readonly Label _statusLabel;
    private readonly ModernButton _reopenBtn;
    private readonly ModernButton _cancelWaitBtn;
    private readonly Label _errorLabel;

    private CancellationTokenSource? _authCts;
    private Uri? _pendingAuthorizeUri;

    public bool LoginSucceeded { get; private set; }

    private readonly Action<Uri>? _openBrowser;

    /// <param name="openBrowser">Replaces the system browser launch (E2E test switch only).</param>
    public LoginForm(IConfigStore configStore, OrangeHubHttpClient http, bool demoMode = false, string? initialNotice = null, Action<Uri>? openBrowser = null)
    {
        _openBrowser = openBrowser;
        _configStore = configStore ?? throw new ArgumentNullException(nameof(configStore));
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _authClient = new DesktopAuthClient(http);
        _demoMode = demoMode;

        _windowIcon = TrayIconFactory.CreateStatusIcon(DropConnectionState.Connected);
        Text = "Mikan Hub · 登录授权";
        Icon = _windowIcon;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = OrangeTheme.PaperBg;
        Font = OrangeTheme.UiFont(9.5f);
        ClientSize = new Size(460, 392);
        DoubleBuffered = true;

        // Header
        var badge = new OrangeLogoBadge { Size = new Size(46, 46), Location = new Point(24, 22) };
        Controls.Add(badge);

        Controls.Add(new Label
        {
            Text = "Mikan Hub",
            Font = OrangeTheme.UiFont(15f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = true,
            Location = new Point(82, 20)
        });

        Controls.Add(new Label
        {
            Text = "连接家庭中心，开启「小橘传书」跨设备瞬传",
            Font = OrangeTheme.UiFont(9f),
            ForeColor = OrangeTheme.InkSecondary,
            AutoSize = true,
            Location = new Point(83, 49)
        });

        // Card
        var card = new RoundedPanel
        {
            Location = new Point(24, 86),
            Size = new Size(412, 212),
            CornerRadius = 13
        };
        Controls.Add(card);

        card.Controls.Add(new Label
        {
            Text = "服务器地址",
            Font = OrangeTheme.UiFont(9f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = true,
            Location = new Point(18, 16)
        });

        _serverUrlBox = new TextBox
        {
            Location = new Point(18, 39),
            Size = new Size(376, 28),
            Font = OrangeTheme.UiFont(10f),
            BorderStyle = BorderStyle.FixedSingle,
            PlaceholderText = "https://hub.example.com"
        };
        card.Controls.Add(_serverUrlBox);

        card.Controls.Add(new Label
        {
            Text = "本机名称（展示给其他设备）",
            Font = OrangeTheme.UiFont(9f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = true,
            Location = new Point(18, 80)
        });

        _deviceNameBox = new TextBox
        {
            Location = new Point(18, 103),
            Size = new Size(376, 28),
            Font = OrangeTheme.UiFont(10f),
            BorderStyle = BorderStyle.FixedSingle
        };
        card.Controls.Add(_deviceNameBox);

        var notePanel = new RoundedPanel
        {
            FillColor = OrangeTheme.SubtleSurface,
            BorderColor = OrangeTheme.SubtleSurface,
            CornerRadius = 9,
            Location = new Point(18, 144),
            Size = new Size(376, 52)
        };
        notePanel.Controls.Add(new Label
        {
            Text = "点下方按钮在浏览器确认即可登录，无需输入密码或复制令牌，\r\n登录状态仅安全保存在本机。",
            Font = OrangeTheme.UiFont(8.4f),
            ForeColor = OrangeTheme.InkSecondary,
            Location = new Point(12, 8),
            Size = new Size(352, 38)
        });
        card.Controls.Add(notePanel);

        // Status panel (visible while polling)
        _statusPanel = new RoundedPanel
        {
            FillColor = OrangeTheme.AccentOrangeSoft,
            BorderColor = OrangeTheme.AccentOrange,
            CornerRadius = 10,
            Location = new Point(24, 308),
            Size = new Size(412, 74),
            Visible = false
        };
        _statusLabel = new Label
        {
            Text = string.Empty,
            Font = OrangeTheme.UiFont(8.6f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            Location = new Point(12, 9),
            Size = new Size(388, 22),
            AutoEllipsis = true
        };
        _reopenBtn = new ModernButton
        {
            Primary = false,
            Text = "重新打开授权页",
            Font = OrangeTheme.UiFont(8.3f),
            Location = new Point(12, 36),
            Size = new Size(124, 28)
        };
        _reopenBtn.Click += (_, _) =>
        {
            if (_pendingAuthorizeUri is not null) OpenBrowser(_pendingAuthorizeUri);
        };
        _cancelWaitBtn = new ModernButton
        {
            Primary = false,
            Text = "取消等待",
            Font = OrangeTheme.UiFont(8.3f),
            Location = new Point(144, 36),
            Size = new Size(88, 28)
        };
        _cancelWaitBtn.Click += (_, _) =>
        {
            CancelAuthFlow();
            SetBusyState(false, null);
        };
        _statusPanel.Controls.AddRange(new Control[] { _statusLabel, _reopenBtn, _cancelWaitBtn });
        Controls.Add(_statusPanel);

        // Error / notice label
        _errorLabel = new Label
        {
            Text = string.Empty,
            Font = OrangeTheme.UiFont(8.5f),
            ForeColor = OrangeTheme.DangerText,
            Location = new Point(26, 305),
            Size = new Size(408, 22),
            Visible = false,
            AutoEllipsis = true
        };
        Controls.Add(_errorLabel);

        // Primary & secondary buttons
        _authorizeBtn = new ModernButton
        {
            Primary = true,
            Text = "浏览器一键授权登录",
            Location = new Point(24, 334),
            Size = new Size(306, 38)
        };
        _authorizeBtn.Click += async (_, _) => await StartAuthorizeAsync();
        Controls.Add(_authorizeBtn);

        _closeBtn = new ModernButton
        {
            Primary = false,
            Text = "稍后再说",
            Font = OrangeTheme.UiFont(9f),
            Location = new Point(340, 334),
            Size = new Size(96, 38)
        };
        _closeBtn.Click += (_, _) =>
        {
            CancelAuthFlow();
            Close();
        };
        Controls.Add(_closeBtn);

        var cfg = _configStore.Load();
        _serverUrlBox.Text = cfg.ServerUrl;
        _deviceNameBox.Text = cfg.DeviceName;

        if (!string.IsNullOrWhiteSpace(initialNotice))
        {
            ShowError(initialNotice);
        }

        FormClosed += (_, _) => CancelAuthFlow();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            CancelAuthFlow();
            _windowIcon.Dispose();
        }
        base.Dispose(disposing);
    }

    private async Task StartAuthorizeAsync()
    {
        _errorLabel.Visible = false;

        string normalizedUrl;
        try
        {
            normalizedUrl = AppConfig.NormalizeServerUrl(_serverUrlBox.Text);
        }
        catch (Exception ex)
        {
            ShowError(ex.Message);
            return;
        }

        var deviceName = string.IsNullOrWhiteSpace(_deviceNameBox.Text)
            ? AppConfig.ResolveDefaultDeviceName()
            : _deviceNameBox.Text.Trim();

        if (_demoMode)
        {
            SetBusyState(true, "演示模式：等待浏览器点击「允许登录」…");
            return;
        }

        CancelAuthFlow();
        _authCts = new CancellationTokenSource();
        var ct = _authCts.Token;

        SetBusyState(true, "正在发起登录授权请求…");

        try
        {
            var cfg = _configStore.Load();
            cfg.ServerUrl = normalizedUrl;
            cfg.DeviceName = deviceName;
            _configStore.Save(cfg);

            _http.SetServerUrl(normalizedUrl, clearCookiesIfChanged: true);
            var start = await _authClient.StartAsync(deviceName, ct);
            _pendingAuthorizeUri = start.FullAuthorizeUri;

            OpenBrowser(start.FullAuthorizeUri);
            SetBusyState(true, "已在系统默认浏览器打开授权页，请点击「允许登录」…");

            var result = await _authClient.WaitForApprovalAsync(start, onPollUpdate: null, ct);
            if (result.Status == AuthPollStatus.Approved)
            {
                LoginSucceeded = true;
                DialogResult = DialogResult.OK;
                Close();
                return;
            }

            SetBusyState(false, null);
            ShowError(result.Message ?? "登录授权未完成，请重试。");
        }
        catch (OperationCanceledException)
        {
            SetBusyState(false, null);
        }
        catch (Exception ex)
        {
            SetBusyState(false, null);
            ShowError(ex.Message);
        }
    }

    private void SetBusyState(bool busy, string? status)
    {
        _authorizeBtn.Enabled = !busy;
        _serverUrlBox.Enabled = !busy;
        _deviceNameBox.Enabled = !busy;
        _statusPanel.Visible = busy;
        _statusLabel.Text = status ?? string.Empty;
        ClientSize = new Size(460, busy ? 448 : 392);
        var btnY = busy ? 392 : 334;
        _authorizeBtn.Location = new Point(24, btnY);
        _closeBtn.Location = new Point(340, btnY);
    }

    private void ShowError(string message)
    {
        _errorLabel.Text = message;
        _errorLabel.Visible = true;
    }

    private void CancelAuthFlow()
    {
        var cts = _authCts;
        _authCts = null;
        if (cts is not null)
        {
            try { cts.Cancel(); } catch { }
            cts.Dispose();
        }
    }

    /// <summary>E2E hook: the same handler as clicking the authorize button.</summary>
    internal bool E2eClickAuthorize()
    {
        if (!_authorizeBtn.Enabled)
        {
            return false;
        }

        InvokeOnClick(_authorizeBtn, EventArgs.Empty);
        return true;
    }

    private void OpenBrowser(Uri uri)
    {
        if (_openBrowser is not null)
        {
            _openBrowser(uri);
            return;
        }

        Process.Start(new ProcessStartInfo
        {
            FileName = uri.AbsoluteUri,
            UseShellExecute = true
        });
    }
}
