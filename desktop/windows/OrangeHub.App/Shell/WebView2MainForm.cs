using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using OrangeHub.App.Native;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Shell;

namespace OrangeHub.App.Shell;

/// <summary>
/// Main Mikan Hub window: hosts the Hub web app in the system Edge WebView2 Runtime with a private
/// user data folder (isolated from Edge). Created once on the UI thread and hidden until opened from the tray.
/// </summary>
public sealed class WebView2MainForm : Form, IWebShellSurface, IWebShellSurfaceLifecycle
{
    private readonly DesktopDataLocation _dataLocation;
    private readonly DesktopLog _log;
    private readonly WebView2 _webView;
    private readonly Icon _windowIcon;
    private Task<bool>? _initTask;
    private bool _everOpened;

    public WebView2MainForm(DesktopDataLocation dataLocation, DesktopLog log)
    {
        _dataLocation = dataLocation ?? throw new ArgumentNullException(nameof(dataLocation));
        _log = log ?? throw new ArgumentNullException(nameof(log));

        Text = "Mikan Hub";
        AutoScaleMode = AutoScaleMode.Dpi;
        MinimumSize = new Size(900, 600);
        Size = new Size(1200, 800);
        StartPosition = FormStartPosition.CenterScreen;
        _windowIcon = TrayIconFactory.CreateStatusIcon(DropConnectionState.Connected);
        Icon = _windowIcon;

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.White,
        };
        Controls.Add(_webView);

        // Create the window handle now (still hidden) so calls from other threads can be marshalled with Invoke.
        _ = Handle;
    }

    public string ModuleId => "mikanhub.main-window";

    public string DisplayTitle => "打开 Mikan Hub";

    public Task OpenRouteAsync(string relativeRoute, MainShellContext context, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(context);
        ObjectDisposedException.ThrowIf(IsDisposed, this);
        if (!InvokeRequired)
        {
            return OpenRouteOnUiAsync(relativeRoute, context, ct);
        }

        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        BeginInvoke(new Action(async () =>
        {
            try
            {
                await OpenRouteOnUiAsync(relativeRoute, context, ct);
                tcs.SetResult();
            }
            catch (Exception ex)
            {
                tcs.SetException(ex);
            }
        }));
        return tcs.Task;
    }

    private async Task OpenRouteOnUiAsync(string relativeRoute, MainShellContext context, CancellationToken ct)
    {
        var serverUri = context.HttpClient.BaseUri
            ?? throw new InvalidOperationException("尚未配置 Mikan Hub 服务器地址，请先登录。");
        var target = WebShellRoute.Resolve(serverUri, relativeRoute);

        if (!await EnsureWebViewAsync())
        {
            return;
        }

        ct.ThrowIfCancellationRequested();
        _log.Info($"Open main window: {target.GetLeftPart(UriPartial.Path)}");
        _webView.CoreWebView2.Navigate(target.AbsoluteUri);
        ShowInForeground();
    }

    private Task<bool> EnsureWebViewAsync()
    {
        // A failed start is not cached: the next open retries.
        if (_initTask is null || (_initTask.IsCompleted && !_initTask.Result))
        {
            _initTask = InitializeWebViewAsync();
        }

        return _initTask;
    }

    private async Task<bool> InitializeWebViewAsync()
    {
        var userDataFolder = _dataLocation.WebViewUserDataFolder;
        Directory.CreateDirectory(userDataFolder);
        var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
        await _webView.EnsureCoreWebView2Async(environment);

        var core = _webView.CoreWebView2;
        var settings = core.Settings;
#if DEBUG
        settings.AreDevToolsEnabled = true;
#else
        settings.AreDevToolsEnabled = false;
#endif
        settings.AreDefaultContextMenusEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.IsStatusBarEnabled = false;
        core.DocumentTitleChanged += (_, _) =>
            Text = string.IsNullOrWhiteSpace(core.DocumentTitle) ? "Mikan Hub" : $"Mikan Hub · {core.DocumentTitle}";

        _log.Info($"WebView2 ready: runtime {environment.BrowserVersionString}, user data folder isolated under data directory.");
        return true;
    }

    private void ShowInForeground()
    {
        _everOpened = true;
        if (!Visible)
        {
            Show();
        }

        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }

        Activate();
        BringToFront();
    }

    public bool TryActivateExisting()
    {
        if (IsDisposed || !_everOpened)
        {
            return false;
        }

        if (InvokeRequired)
        {
            return (bool)Invoke(new Func<bool>(TryActivateExisting));
        }

        ShowInForeground();
        return true;
    }

    public void OnTraySignedOut()
    {
    }

    public void Shutdown()
    {
        if (IsDisposed)
        {
            return;
        }

        if (InvokeRequired)
        {
            Invoke(new Action(Shutdown));
            return;
        }

        _log.Info("Main window shut down (tray exit).");
        Close();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _webView.Dispose();
            _windowIcon.Dispose();
        }

        base.Dispose(disposing);
    }
}
