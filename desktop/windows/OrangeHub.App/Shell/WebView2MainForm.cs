using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;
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
    private readonly WebShellTestSwitches _testSwitches;
    private WebView2 _webView;
    private readonly Icon _windowIcon;
    private readonly System.Windows.Forms.Timer _cookieSyncTimer;
    private Task<bool>? _initTask;
    private bool _everOpened;
    private bool _hasPage;
    private bool _exitRequested;
    private WebShellTheme _theme = WebShellTheme.Light;
    private MainShellContext? _context;
    private WebShellCookieBridge? _cookieBridge;
    private WebShellNavigationPolicy? _navigationPolicy;
    private bool _expectBlankNavigation;
    private string? _deviceScriptId;
    private string? _deviceScriptKey;
    private Uri? _origin;
    private bool _cookieSyncRunning;

    /// <summary>The page signed out (session cookie gone): DPAPI is already cleared, the tray must go signed-out.</summary>
    public event Action? SignedOutInWeb;

    /// <summary>A problem the user must see (for example a failed DPAPI write-back).</summary>
    public event Action<string>? UserWarning;

    public WebView2MainForm(DesktopDataLocation dataLocation, DesktopLog log, WebShellTestSwitches testSwitches)
    {
        _dataLocation = dataLocation ?? throw new ArgumentNullException(nameof(dataLocation));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _testSwitches = testSwitches ?? throw new ArgumentNullException(nameof(testSwitches));

        Text = "Mikan Hub";
        AutoScaleMode = AutoScaleMode.Dpi;
        MinimumSize = new Size(900, 600);
        Size = new Size(1200, 800);
        StartPosition = FormStartPosition.CenterScreen;
        _windowIcon = TrayIconFactory.CreateStatusIcon(DropConnectionState.Connected);
        Icon = _windowIcon;

        _webView = CreateWebViewControl();

        // Low-frequency read-back of renewals or a sign-out made by the page.
        _cookieSyncTimer = new System.Windows.Forms.Timer { Interval = (int)CookieSyncInterval.TotalMilliseconds };
        _cookieSyncTimer.Tick += (_, _) => _ = SyncCookiesAsync("timer");

        // Create the window handle now (still hidden) so calls from other threads can be marshalled with Invoke.
        _ = Handle;
        ApplyTheme();
        SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
    }

    private static readonly TimeSpan CookieSyncInterval = TimeSpan.FromSeconds(60);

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

        if (!await EnsureWebViewAsync(target))
        {
            return;
        }

        ct.ThrowIfCancellationRequested();
        var cookieManager = _webView.CoreWebView2.CookieManager;
        var origin = new Uri(serverUri.GetLeftPart(UriPartial.Authority) + "/");
        if (_origin is not null && !new WebShellNavigationPolicy(_origin).IsSameOrigin(origin))
        {
            // Server switched: nothing from the previous server may remain in the profile.
            cookieManager.DeleteAllCookies();
            _log.Info("Server changed: cleared all WebView2 cookies.");
        }

        _origin = origin;
        _context = context;
        _cookieBridge = new WebShellCookieBridge(origin);
        _navigationPolicy = new WebShellNavigationPolicy(origin);
        InjectSessionCookies(context, _cookieBridge, cookieManager);
        await EnsureDeviceIdentityScriptAsync(origin, context.ConfigStore.Load().DeviceId);

        _log.Info($"Open main window: {target.GetLeftPart(UriPartial.Path)}");
        _webView.CoreWebView2.Navigate(target.AbsoluteUri);
        _hasPage = true;
        _cookieSyncTimer.Start();
        ShowInForeground();
    }

    /// <summary>
    /// Makes the Hub's 小橘传书 page use this desktop client's device id, so the PC is registered once and
    /// never offered to itself as a send target.
    /// </summary>
    private async Task EnsureDeviceIdentityScriptAsync(Uri origin, string? deviceId)
    {
        var key = $"{origin}|{deviceId}";
        if (key == _deviceScriptKey)
        {
            return;
        }

        var core = _webView.CoreWebView2;
        if (_deviceScriptId is not null)
        {
            core.RemoveScriptToExecuteOnDocumentCreated(_deviceScriptId);
            _deviceScriptId = null;
        }

        var script = WebShellDeviceIdentity.BuildDocumentScript(origin, deviceId);
        if (script is null)
        {
            _log.Warn("No valid device id in the config: the 小橘传书 page will register its own device id.");
        }
        else
        {
            _deviceScriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(script);
        }

        _deviceScriptKey = key;
    }

    /// <summary>Mirrors the tray's same-origin session cookies into WebView2 so the page opens signed in.</summary>
    private void InjectSessionCookies(MainShellContext context, WebShellCookieBridge bridge, CoreWebView2CookieManager cookieManager)
    {
        var cookies = bridge.ToWebViewCookies(context.HttpClient.GetCurrentCookiesSnapshot(), DateTimeOffset.UtcNow);
        if (cookies.Count == 0)
        {
            throw new InvalidOperationException("本机登录凭据中没有可用于主界面的会话，请重新登录 Mikan Hub。");
        }

        foreach (var c in cookies)
        {
            var cookie = cookieManager.CreateCookie(c.Name, c.Value, c.Domain, c.Path);
            cookie.IsHttpOnly = c.HttpOnly;
            cookie.IsSecure = c.Secure;
            cookie.SameSite = c.SameSite switch
            {
                WebShellCookieSameSite.Strict => CoreWebView2CookieSameSiteKind.Strict,
                WebShellCookieSameSite.None => CoreWebView2CookieSameSiteKind.None,
                _ => CoreWebView2CookieSameSiteKind.Lax,
            };
            if (c.Expires is { } expires)
            {
                cookie.Expires = expires.UtcDateTime;
            }

            cookieManager.AddOrUpdateCookie(cookie);
        }

        _log.Info($"Injected {cookies.Count} same-origin session cookie(s) into WebView2.");
    }

    /// <summary>
    /// Reads WebView2 cookies back: deletes cookies outside the server origin, writes a renewed session back
    /// through DPAPI, and treats a missing session cookie as a sign-out made in the page.
    /// </summary>
    private async Task SyncCookiesAsync(string reason)
    {
        var context = _context;
        var bridge = _cookieBridge;
        var core = _webView.CoreWebView2;
        if (_cookieSyncRunning || context is null || bridge is null || core is null || IsDisposed)
        {
            return;
        }

        _cookieSyncRunning = true;
        try
        {
            var now = DateTimeOffset.UtcNow;
            var webCookies = await core.CookieManager.GetCookiesAsync(null);
            var descriptors = webCookies.Select(ToDescriptor).ToList();

            var foreign = bridge.SelectCookiesOutsideOrigin(descriptors, now);
            foreach (var f in foreign)
            {
                var match = webCookies.FirstOrDefault(w => w.Name == f.Name && w.Domain == f.Domain && w.Path == f.Path);
                if (match is not null)
                {
                    core.CookieManager.DeleteCookie(match);
                }
            }

            if (foreign.Count > 0)
            {
                _log.Info($"Cookie sync ({reason}): deleted {foreign.Count} cookie(s) outside the server origin.");
            }

            var session = context.HttpClient.GetCurrentCookiesSnapshot();
            if (session.Count == 0)
            {
                // Tray is signed out; OnTraySignedOut already cleared the page session.
                return;
            }

            var decision = bridge.CompareWithSession(session, descriptors, now);
            switch (decision.Kind)
            {
                case WebShellCookieSyncKind.Renewed:
                    try
                    {
                        context.HttpClient.ReplaceAndPersistSessionCookies(decision.CookiesToPersist, context.HttpClient.UserDisplayName);
                        _log.Info($"Cookie sync ({reason}): session renewed in the page, written back through DPAPI.");
                    }
                    catch (Exception ex)
                    {
                        _log.Error($"Cookie sync ({reason}): failed to write the renewed session back", ex);
                        UserWarning?.Invoke($"主界面的登录续期未能保存到本机：{ex.Message}");
                    }

                    break;

                case WebShellCookieSyncKind.SignedOutInWeb:
                    _log.Info($"Cookie sync ({reason}): session cookie gone from the page, signing the tray out.");
                    try
                    {
                        context.HttpClient.ClearSession();
                    }
                    catch (Exception ex)
                    {
                        _log.Error("Clearing the DPAPI session after a page sign-out failed", ex);
                        UserWarning?.Invoke($"已在主界面退出登录，但清除本机凭据文件失败：{ex.Message}");
                    }

                    SignedOutInWeb?.Invoke();
                    break;
            }
        }
        catch (Exception ex)
        {
            _log.Error($"Cookie sync ({reason}) failed", ex);
        }
        finally
        {
            _cookieSyncRunning = false;
        }
    }

    private static WebShellCookieDescriptor ToDescriptor(CoreWebView2Cookie c) => new(
        c.Name,
        c.Value,
        c.Domain,
        c.Path,
        c.IsSession ? null : new DateTimeOffset(c.Expires.ToUniversalTime(), TimeSpan.Zero),
        c.IsSecure,
        c.IsHttpOnly,
        c.SameSite switch
        {
            CoreWebView2CookieSameSiteKind.Strict => WebShellCookieSameSite.Strict,
            CoreWebView2CookieSameSiteKind.None => WebShellCookieSameSite.None,
            _ => WebShellCookieSameSite.Lax,
        });

    private WebView2 CreateWebViewControl()
    {
        var webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = BackColor == Color.Empty ? Color.White : BackColor,
        };
        Controls.Add(webView);
        return webView;
    }

    private Task<bool> EnsureWebViewAsync(Uri target)
    {
        // A failed start is not cached: the next open retries.
        if (_initTask is null || (_initTask.IsCompleted && !_initTask.Result))
        {
            _initTask = InitializeWebViewAsync(target);
        }

        return _initTask;
    }

    /// <summary>
    /// Starts WebView2. Every failure (runtime missing, data folder not writable, CoreWebView2 init error)
    /// is logged and shown in an explicit dialog; the system browser is used only if the user picks it.
    /// </summary>
    private async Task<bool> InitializeWebViewAsync(Uri target)
    {
        // Test switch: a runtime folder that does not exist behaves like a machine without WebView2.
        var browserFolder = _testSwitches.SimulateRuntimeUnavailable
            ? Path.Combine(_dataLocation.DataDirectory, "test-missing-webview2-runtime")
            : null;

        string? runtimeVersion = null;
        Exception? probeError = null;
        try
        {
            runtimeVersion = CoreWebView2Environment.GetAvailableBrowserVersionString(browserFolder);
        }
        catch (Exception ex)
        {
            probeError = ex;
        }

        var availability = WebShellAvailability.FromRuntimeProbe(runtimeVersion, probeError);
        if (availability.Failure is { } runtimeFailure)
        {
            return FailStartup(runtimeFailure, target);
        }

        var userDataFolder = _dataLocation.WebViewUserDataFolder;
        try
        {
            Directory.CreateDirectory(userDataFolder);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return FailStartup(WebShellAvailability.FromException(WebShellFailureKind.UserDataFolderNotWritable, ex).Failure!, target);
        }

        CoreWebView2Environment environment;
        try
        {
            environment = await CoreWebView2Environment.CreateAsync(browserFolder, userDataFolder);
            await _webView.EnsureCoreWebView2Async(environment);
        }
        catch (Exception ex)
        {
            // The control cannot be initialized again after a failed start: replace it for the next attempt.
            Controls.Remove(_webView);
            _webView.Dispose();
            _webView = CreateWebViewControl();
            return FailStartup(WebShellAvailability.FromException(WebShellFailureClassifier.Classify(ex), ex).Failure!, target);
        }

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
        ApplyTheme();
        core.DocumentTitleChanged += (_, _) =>
        {
            var title = core.DocumentTitle?.Trim() ?? string.Empty;
            Text = title.Length == 0 ? "Mikan Hub"
                : title.Contains("Mikan Hub", StringComparison.OrdinalIgnoreCase) ? title
                : $"Mikan Hub · {title}";
        };
        core.NavigationStarting += OnNavigationStarting;
        core.FrameNavigationStarting += OnFrameNavigationStarting;
        core.NewWindowRequested += OnNewWindowRequested;
        core.DownloadStarting += OnDownloadStarting;
        core.PermissionRequested += OnPermissionRequested;
        // <input type="file"> (including webkitdirectory folder pickers) is left to WebView2's native
        // file/folder dialogs: no handler intercepts it.
        core.NavigationCompleted += (_, e) =>
        {
            if (!e.IsSuccess)
            {
                _log.Warn($"Navigation failed: {e.WebErrorStatus} (HTTP {e.HttpStatusCode}).");
            }

            _ = SyncCookiesAsync("navigation");
        };

        _log.Info($"WebView2 ready: runtime {environment.BrowserVersionString}, user data folder isolated under data directory.");
        return true;
    }

    private bool FailStartup(WebShellFailure failure, Uri target)
    {
        _log.Error($"Main window unavailable ({failure.Kind}): {failure.TechnicalDetail}");
        var prompt = WebShellFailurePrompt.Create(failure);
        var buttons = prompt.Options.Select(o => new TaskDialogButton(o.Label)).ToList();
        var page = new TaskDialogPage
        {
            Caption = prompt.Caption,
            Heading = prompt.Heading,
            Text = prompt.Message,
            Icon = TaskDialogIcon.Error,
            Footnote = new TaskDialogFootnote(prompt.TechnicalDetail),
            AllowCancel = true,
            SizeToContent = true,
        };
        foreach (var button in buttons)
        {
            page.Buttons.Add(button);
        }

        page.DefaultButton = buttons[prompt.DefaultOptionIndex];
        var clicked = TaskDialog.ShowDialog(page, TaskDialogStartupLocation.CenterScreen);
        var choice = prompt.ChoiceFor(buttons.IndexOf(clicked));
        _log.Info($"Main window failure dialog closed: {(choice is null ? "cancel" : choice.ToString())}.");
        if (choice == WebShellFallbackAction.OpenInSystemBrowser)
        {
            OpenInSystemBrowser(target.AbsoluteUri, "fallback");
        }

        return false;
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        var expectBlank = _expectBlankNavigation;
        _expectBlankNavigation = false;
        var action = _navigationPolicy?.Evaluate(e.Uri, isInitialNavigation: expectBlank)
            ?? (expectBlank ? WebShellNavigationAction.AllowInShell : WebShellNavigationAction.Block);
        ApplyNavigationDecision(action, e.Uri, "navigation", cancel: () => e.Cancel = true);
    }

    private void OnFrameNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        var action = _navigationPolicy?.EvaluateFrame(e.Uri, e.IsUserInitiated) ?? WebShellNavigationAction.Block;
        ApplyNavigationDecision(action, e.Uri, "frame", cancel: () => e.Cancel = true);
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        // The shell never opens extra WebView2 windows: same-origin targets load in the main window.
        e.Handled = true;
        var action = _navigationPolicy?.EvaluateNewWindow(e.Uri) ?? WebShellNavigationAction.Block;
        if (action == WebShellNavigationAction.AllowInShell)
        {
            _webView.CoreWebView2.Navigate(e.Uri);
            return;
        }

        ApplyNavigationDecision(action, e.Uri, "new-window", cancel: () => { });
    }

    private void ApplyNavigationDecision(WebShellNavigationAction action, string url, string source, Action cancel)
    {
        switch (action)
        {
            case WebShellNavigationAction.AllowInShell:
                return;
            case WebShellNavigationAction.OpenInSystemBrowser:
                cancel();
                OpenInSystemBrowser(url, source);
                return;
            default:
                cancel();
                _log.Warn($"Blocked {source} to {DescribeForLog(url)}.");
                return;
        }
    }

    /// <summary>Hands a cross-origin http(s) URL to the default browser; failures are shown, never swallowed.</summary>
    private void OpenInSystemBrowser(string url, string source)
    {
        if (_testSwitches.ExternalBrowserLogOnly)
        {
            _log.Info($"[test] External browser suppressed ({source}): {url}");
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            _log.Info($"Opened {source} in the system browser: {DescribeForLog(url)}.");
        }
        catch (Exception ex)
        {
            _log.Error($"Opening {DescribeForLog(url)} in the system browser failed", ex);
            MessageBox.Show(this, $"无法用系统浏览器打开这个链接：{ex.Message}\n\n{url}", "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void OnPermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        var decision = _navigationPolicy is null
            ? WebShellPermissionDecision.Deny
            : WebShellPermissionPolicy.Decide(_navigationPolicy, e.PermissionKind.ToString(), e.Uri);
        switch (decision)
        {
            case WebShellPermissionDecision.Allow:
                e.State = CoreWebView2PermissionState.Allow;
                break;
            case WebShellPermissionDecision.Deny:
                e.State = CoreWebView2PermissionState.Deny;
                break;
        }

        _log.Info($"Permission {e.PermissionKind} from {DescribeForLog(e.Uri)}: {decision}.");
    }

    /// <summary>Saves downloads into the receive folder under a sanitized, non-colliding name.</summary>
    private void OnDownloadStarting(object? sender, CoreWebView2DownloadStartingEventArgs e)
    {
        string target;
        try
        {
            var folder = WebShellDownloadReport.ChooseFolder(_context?.ConfigStore.Load().DownloadDirectory);
            Directory.CreateDirectory(folder);
            target = WebShellDownloadPathPolicy.ResolveTargetPath(Path.GetFileName(e.ResultFilePath), folder);
        }
        catch (Exception ex)
        {
            e.Cancel = true;
            _log.Error("Download rejected: no valid target path", ex);
            BeginInvoke(() => MessageBox.Show(this, $"无法保存下载的文件：{ex.Message}", "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Error));
            return;
        }

        e.ResultFilePath = target;
        e.Handled = true; // our own completion prompt replaces the WebView2 download flyout
        var operation = e.DownloadOperation;
        _log.Info($"Download started: {Path.GetFileName(target)}");
        operation.StateChanged += (_, _) =>
        {
            if (operation.State == CoreWebView2DownloadState.InProgress)
            {
                return;
            }

            var path = operation.ResultFilePath;
            var notice = operation.State == CoreWebView2DownloadState.Completed
                ? WebShellDownloadReport.Completed(path)
                : WebShellDownloadReport.Interrupted(Path.GetFileName(path), operation.InterruptReason.ToString());
            _log.Info($"Download {operation.State}: {Path.GetFileName(path)} ({operation.InterruptReason}).");
            if (notice.NotifyUser)
            {
                BeginInvoke(() => ShowDownloadNotice(notice, path));
            }
        };
    }

    private void ShowDownloadNotice(WebShellDownloadNotice notice, string path)
    {
        if (!notice.OfferOpenFolder)
        {
            MessageBox.Show(this, notice.Message, "Mikan Hub · 下载", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }

        // Task dialog so the buttons are Chinese like the rest of the app (MessageBox uses the OS language).
        var open = new TaskDialogButton("打开所在文件夹");
        var close = new TaskDialogButton("关闭");
        var page = new TaskDialogPage
        {
            Caption = "Mikan Hub · 下载完成",
            Text = notice.Message,
            Icon = TaskDialogIcon.Information,
            AllowCancel = true,
            Buttons = { open, close },
            DefaultButton = close,
        };
        if (TaskDialog.ShowDialog(this, page) != open)
        {
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo("explorer.exe") { ArgumentList = { $"/select,{path}" }, UseShellExecute = false });
        }
        catch (Exception ex)
        {
            _log.Error("Opening the download folder failed", ex);
            MessageBox.Show(this, $"无法打开所在文件夹：{ex.Message}", "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    /// <summary>Scheme and host only: query strings can carry tokens.</summary>
    private static string DescribeForLog(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return "(empty URL)";
        }

        if (Uri.TryCreate(url, UriKind.Absolute, out var uri))
        {
            // mailto: and similar carry addresses in the "host": log only the scheme for them.
            var isHttp = uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps;
            return isHttp && uri.Host.Length > 0 ? $"{uri.Scheme}://{uri.Host}" : $"{uri.Scheme}:";
        }

        return "(invalid URL)";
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

    /// <summary>Shows the window as it was left (page and scroll position kept); false when it has no page yet.</summary>
    public bool TryActivateExisting()
    {
        if (IsDisposed || !_everOpened || !_hasPage)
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
        if (IsDisposed)
        {
            return;
        }

        if (InvokeRequired)
        {
            Invoke(new Action(OnTraySignedOut));
            return;
        }

        var core = _webView.CoreWebView2;
        _cookieSyncTimer.Stop();
        if (core is not null)
        {
            core.CookieManager.DeleteAllCookies();
            _expectBlankNavigation = true;
            core.Navigate("about:blank");
        }

        _hasPage = false;
        Hide();
        _log.Info("Tray signed out: cleared WebView2 cookies and reset the main window.");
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

        _exitRequested = true;
        _log.Info("Main window shut down (tray exit).");
        Close();
    }

    // ---- E2E hooks (used only by E2eTestHooks, on the UI thread) ----

    internal (IntPtr Handle, IntPtr WebViewHandle, bool Visible, string Title, string? Url) E2eSnapshot() =>
        (Handle, _webView.Handle, Visible, Text, _webView.CoreWebView2?.Source);

    internal async Task E2eCapturePreviewAsync(Stream stream)
    {
        var core = _webView.CoreWebView2 ?? throw new InvalidOperationException("The main window has no page yet.");
        await core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
    }

    internal async Task<string> E2eEvalAsync(string script)
    {
        var core = _webView.CoreWebView2 ?? throw new InvalidOperationException("The main window has no page yet.");
        return await core.ExecuteScriptAsync(script);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        _ = SyncCookiesAsync("close");
        var trigger = e.CloseReason switch
        {
            CloseReason.UserClosing => MainWindowCloseTrigger.UserClosing,
            CloseReason.ApplicationExitCall => MainWindowCloseTrigger.ApplicationExit,
            CloseReason.WindowsShutDown => MainWindowCloseTrigger.WindowsShutDown,
            CloseReason.TaskManagerClosing => MainWindowCloseTrigger.TaskManagerClosing,
            _ => MainWindowCloseTrigger.Other,
        };
        if (MainWindowClosePolicy.Decide(trigger, _exitRequested) == MainWindowCloseAction.HideToTray)
        {
            e.Cancel = true;
            Hide();
            _log.Info("Main window hidden to the tray (process keeps running).");
            return;
        }

        _cookieSyncTimer.Stop();
        base.OnFormClosing(e);
    }

    private void OnUserPreferenceChanged(object? sender, UserPreferenceChangedEventArgs e)
    {
        if (e.Category is UserPreferenceCategory.General or UserPreferenceCategory.Color or UserPreferenceCategory.VisualStyle
            && IsHandleCreated && !IsDisposed)
        {
            BeginInvoke(ApplyTheme);
        }
    }

    /// <summary>Applies the Windows app theme (or the test override) to the title bar and the page.</summary>
    private void ApplyTheme()
    {
        var theme = WebShellThemePolicy.Resolve(_testSwitches.Theme, ReadAppsUseLightTheme());
        var dark = theme == WebShellTheme.Dark;
        var useDark = dark ? 1 : 0;
        if (IsHandleCreated)
        {
            var hr = DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkMode, ref useDark, sizeof(int));
            if (hr != 0)
            {
                _log.Warn($"DwmSetWindowAttribute(dark title bar) returned 0x{hr:X8}.");
            }
        }

        var background = dark ? Color.FromArgb(32, 32, 32) : Color.White;
        BackColor = background;
        _webView.DefaultBackgroundColor = background;
        if (_webView.CoreWebView2 is { } core)
        {
            core.Profile.PreferredColorScheme = _testSwitches.Theme switch
            {
                WebShellThemePreference.Dark => CoreWebView2PreferredColorScheme.Dark,
                WebShellThemePreference.Light => CoreWebView2PreferredColorScheme.Light,
                _ => CoreWebView2PreferredColorScheme.Auto,
            };
        }

        if (theme != _theme)
        {
            _log.Info($"Theme: {theme} (preference {_testSwitches.Theme}).");
            _theme = theme;
        }
    }

    private static int? ReadAppsUseLightTheme()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("AppsUseLightTheme") is int value ? value : null;
        }
        catch (Exception ex) when (ex is System.Security.SecurityException or UnauthorizedAccessException or IOException)
        {
            return null;
        }
    }

    private const int DwmwaUseImmersiveDarkMode = 20;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            SystemEvents.UserPreferenceChanged -= OnUserPreferenceChanged;
            _cookieSyncTimer.Dispose();
            _webView.Dispose();
            _windowIcon.Dispose();
        }

        base.Dispose(disposing);
    }
}
