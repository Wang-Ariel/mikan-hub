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
/// Main Mikan Hub window: hosts the Hub web app in the system Edge WebView2 Runtime. The browsing session
/// is InPrivate (cookies, cache and storage stay in memory and are gone when the app exits) and lives under
/// a private user data folder isolated from Edge. Created once on the UI thread and hidden until opened.
/// </summary>
public sealed class WebView2MainForm : Form, IWebShellSurface, IWebShellSurfaceLifecycle
{
    private static readonly TimeSpan CookieSyncInterval = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan FinalSyncTimeout = TimeSpan.FromSeconds(5);

    private readonly DesktopDataLocation _dataLocation;
    private readonly DesktopLog _log;
    private readonly WebShellTestSwitches _testSwitches;
    private readonly Icon _windowIcon;
    private readonly System.Windows.Forms.Timer _cookieSyncTimer;
    private readonly WebShellSessionSync _sync;
    private WebView2 _webView;
    private CoreWebView2Environment? _environment;
    private Task<bool>? _initTask;
    private bool _everOpened;
    private bool _hasPage;
    private bool _exitRequested;
    private WebShellTheme _theme = WebShellTheme.Light;
    private MainShellContext? _context;
    private WebShellNavigationPolicy? _navigationPolicy;
    private string? _resourceFilter;
    private bool _expectBlankNavigation;
    private ulong _trackedNavigationId;
    private string? _trackedNavigationUrl;

    /// <summary>
    /// The page signed out and DPAPI was cleared; the argument is the tray session epoch right after the clear, so
    /// the tray can tell whether it has been signed in again since.
    /// </summary>
    public event Action<long>? SignedOutInWeb;

    /// <summary>A problem the user must see (failed read-back or DPAPI write, conflicting renewals).</summary>
    public event Action<string>? UserWarning;

    /// <summary>The page asked for 小橘传书 (/drop): the tray opens its native send window instead.</summary>
    public event Action? NativeDropRequested;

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
        _sync = new WebShellSessionSync(
            new WebViewCookieJar(() => _webView.CoreWebView2, FreezePageAsync),
            new TraySessionAdapter(() => _context?.HttpClient));
        // Raised from inside the sync queue whoever caused them, so a late or unawaited result is never lost.
        _sync.PageSessionEnded += ResetSurface;
        _sync.SignedOutInWeb += signedOut =>
        {
            _log.Info($"Page signed out: tray session cleared (epoch {signedOut.ClearedEpoch} -> {signedOut.EpochAfterClear}).");
            ResetSurface();
            SignedOutInWeb?.Invoke(signedOut.EpochAfterClear);
        };

        // Low-frequency read-back of renewals or a sign-out made by the page.
        _cookieSyncTimer = new System.Windows.Forms.Timer { Interval = (int)CookieSyncInterval.TotalMilliseconds };
        _cookieSyncTimer.Tick += (_, _) => _ = RunSyncAsync("timer");

        // Create the window handle now (still hidden) so calls from other threads can be marshalled with Invoke.
        _ = Handle;
        ApplyTheme();
        SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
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
        // The session and server this open is for, read before anything else: if the tray moves on before the
        // page is shown, the open is abandoned instead of showing another session.
        var requested = context.HttpClient.GetSessionState();
        var serverUri = requested.BaseUri
            ?? throw new InvalidOperationException("尚未配置 Mikan Hub 服务器地址，请先登录。");
        var target = WebShellRoute.Resolve(serverUri, relativeRoute);
        var origin = new Uri(serverUri.GetLeftPart(UriPartial.Authority) + "/");
        var policy = new WebShellNavigationPolicy(origin);
        if (policy.Evaluate(target.AbsoluteUri) == WebShellNavigationAction.OpenNativeDrop)
        {
            _log.Info("Route /drop opens the native 小橘传书 window.");
            NativeDropRequested?.Invoke();
            return;
        }

        if (!await EnsureWebViewAsync(target))
        {
            return;
        }

        ct.ThrowIfCancellationRequested();
        _context = context;
        _navigationPolicy = policy;
        ConfigureSameHostFilter(origin);
        var begin = await _sync.BeginAsync(origin, requested);
        HandleSyncOutcome(begin.Outcome, "open", warnUser: begin.Started);
        if (!begin.Started || !_sync.IsActive)
        {
            // Nothing is shown: no cookie of another session, failed read or sign-out may reach the page.
            ResetSurface();
            throw new InvalidOperationException(begin.Started ? "登录状态刚刚发生变化，请重新打开主界面。" : begin.FailureMessage);
        }

        _log.Info($"Page session ready ({begin.Outcome.Kind}, tray session epoch {_sync.PageEpoch}); opening {target.GetLeftPart(UriPartial.Path)}");

        // This navigation replaces any reset still on its way to about:blank.
        _expectBlankNavigation = false;
        _webView.CoreWebView2.Navigate(target.AbsoluteUri);
        _hasPage = true;
        _cookieSyncTimer.Start();
        ShowInForeground();
    }

    /// <summary>
    /// Reads the page cookies back (and retries pending clears) and acts on the outcome; failures are shown,
    /// never dropped.
    /// </summary>
    private async Task RunSyncAsync(string reason)
    {
        if (IsDisposed)
        {
            return;
        }

        try
        {
            HandleSyncOutcome(await _sync.SyncAsync(), reason);
        }
        catch (Exception ex)
        {
            _log.Error($"Cookie sync ({reason}) failed", ex);
            UserWarning?.Invoke($"同步主界面登录状态时出错：{ex.Message}");
        }
    }

    private void HandleSyncOutcome(WebShellSyncOutcome outcome, string reason, bool warnUser = true)
    {
        if (outcome.Kind is not (WebShellSyncOutcomeKind.NoChange or WebShellSyncOutcomeKind.Skipped))
        {
            _log.Info($"Cookie sync ({reason}): {outcome.Kind}{(outcome.Detail is null ? string.Empty : " - " + outcome.Detail)}.");
        }

        // Sign-outs and dropped page sessions are handled through the sync's events; an abandoned open only
        // needs the window emptied.
        if (outcome.Kind is WebShellSyncOutcomeKind.Stale or WebShellSyncOutcomeKind.TraySessionEnded)
        {
            ResetSurface();
        }

        if (warnUser && outcome.NeedsUserAttention)
        {
            UserWarning?.Invoke(outcome.UserMessage);
        }
    }

    /// <summary>
    /// Intercepts every request to the server host from any requester (main document, iframes, dedicated,
    /// shared and service workers): cookies are not isolated by port, so the server host on another origin gets
    /// a 403, and the 小橘传书 page (/drop) gets a 204 so it never loads here (see WebShellResourcePolicy).
    /// </summary>
    private void ConfigureSameHostFilter(Uri origin)
    {
        var core = _webView.CoreWebView2;
        var filter = WebShellResourcePolicy.HostFilter(origin);
        if (_resourceFilter == filter)
        {
            return;
        }

        if (_resourceFilter is not null)
        {
            core.RemoveWebResourceRequestedFilter(
                _resourceFilter, CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        }

        core.AddWebResourceRequestedFilter(filter, CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        _resourceFilter = filter;
    }

    private void OnWebResourceRequested(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        if (_navigationPolicy is not { } policy || _environment is null)
        {
            return;
        }

        switch (WebShellResourcePolicy.Decide(policy, e.Request.Uri))
        {
            case WebShellResourceDecision.Forbid:
                e.Response = _environment.CreateWebResourceResponse(null, 403, "Forbidden", "Content-Type: text/plain");
                _log.Warn($"Refused a request to the server host on another origin: {DescribeForLog(e.Request.Uri)} ({e.RequestedSourceKind}, {e.ResourceContext}).");
                break;
            case WebShellResourceDecision.NoContent:
                // A /drop request that got past NavigationStarting (e.g. issued by the page's service worker)
                // never reaches the server.
                e.Response = _environment.CreateWebResourceResponse(null, 204, "No Content", string.Empty);
                _log.Info($"Stopped a /drop page request before it reached the server ({e.RequestedSourceKind}, {e.ResourceContext}).");
                break;
        }
    }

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
    /// Starts WebView2. Every failure (runtime missing, data folder not writable, CoreWebView2 init or settings
    /// error) is logged and shown in an explicit dialog; the system browser is used only if the user picks it.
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
            ShowFailure(runtimeFailure, target);
            return false;
        }

        var userDataFolder = _dataLocation.WebViewUserDataFolder;
        try
        {
            Directory.CreateDirectory(userDataFolder);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            ShowFailure(WebShellAvailability.FromException(WebShellFailureKind.UserDataFolderNotWritable, ex).Failure!, target);
            return false;
        }

        try
        {
            _environment = await CoreWebView2Environment.CreateAsync(browserFolder, userDataFolder);
            var options = _environment.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled = true; // nothing of the browsing session is written to disk
            options.ProfileName = "MikanHub";
            await _webView.EnsureCoreWebView2Async(_environment, options);
            ConfigureCore(_webView.CoreWebView2);
        }
        catch (Exception ex)
        {
            // The control cannot be initialized again after a failed start: replace it for the next attempt.
            Controls.Remove(_webView);
            _webView.Dispose();
            _webView = CreateWebViewControl();
            _environment = null;
            ShowFailure(WebShellAvailability.FromException(WebShellFailureClassifier.Classify(ex), ex).Failure!, target);
            return false;
        }

        _log.Info($"WebView2 ready: runtime {_environment.BrowserVersionString}, InPrivate profile under the data directory.");
        return true;
    }

    private void ConfigureCore(CoreWebView2 core)
    {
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
        core.WebResourceRequested += OnWebResourceRequested;
        // <input type="file"> (including webkitdirectory folder pickers) is left to WebView2's native
        // file/folder dialogs: no handler intercepts it.
        core.NavigationCompleted += OnNavigationCompleted;
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (string.Equals(_webView.CoreWebView2?.Source, "about:blank", StringComparison.OrdinalIgnoreCase)
            && _blankReached is { } reached)
        {
            _blankReached = null;
            reached.TrySetResult();
        }
        var tracked = e.NavigationId == _trackedNavigationId;
        var failure = tracked ? WebShellNavigationFailurePolicy.Classify(e.IsSuccess, e.WebErrorStatus.ToString(), e.HttpStatusCode) : null;
        if (!e.IsSuccess)
        {
            _log.Warn($"Navigation finished without success: {e.WebErrorStatus} (HTTP {e.HttpStatusCode}).");
        }

        if (failure is not null && _trackedNavigationUrl is { } url)
        {
            // A failed page is not kept as "the page to show again": the next open navigates anew.
            _hasPage = false;
            BeginInvoke(() => OfferLoadFailureChoices(failure, url));
            return;
        }

        var source = _webView.CoreWebView2?.Source;
        if (!string.Equals(source, "about:blank", StringComparison.OrdinalIgnoreCase))
        {
            _ = RunSyncAsync("navigation");
        }
    }

    private void OfferLoadFailureChoices(WebShellFailure failure, string url)
    {
        switch (ShowFailure(failure, new Uri(url)))
        {
            case WebShellFallbackAction.Retry when _webView.CoreWebView2 is { } core:
                _log.Info("Retrying the failed page.");
                core.Navigate(url);
                _hasPage = true;
                break;
        }
    }

    /// <summary>Shows a failure with its fallbacks; only an explicit click acts, closing the dialog cancels.</summary>
    private WebShellFallbackAction? ShowFailure(WebShellFailure failure, Uri target)
    {
        _log.Error($"Main window problem ({failure.Kind}): {failure.TechnicalDetail}");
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
        var clicked = Visible
            ? TaskDialog.ShowDialog(this, page, TaskDialogStartupLocation.CenterOwner)
            : TaskDialog.ShowDialog(page, TaskDialogStartupLocation.CenterScreen);
        var choice = prompt.ChoiceFor(buttons.IndexOf(clicked));
        _log.Info($"Main window failure dialog closed: {(choice is null ? "cancel" : choice.ToString())}.");
        if (choice == WebShellFallbackAction.OpenInSystemBrowser)
        {
            OpenInSystemBrowser(target.AbsoluteUri, "fallback");
        }

        return choice;
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        // Only the shell's own about:blank consumes the expectation: another navigation starting first (or a
        // page navigation the reset cancels) must not use it up, or the reset's about:blank would be blocked.
        var expectBlank = _expectBlankNavigation && string.Equals(e.Uri, "about:blank", StringComparison.OrdinalIgnoreCase);
        if (expectBlank)
        {
            _expectBlankNavigation = false;
        }
        var action = _navigationPolicy?.Evaluate(e.Uri, isInitialNavigation: expectBlank)
            ?? (expectBlank ? WebShellNavigationAction.AllowInShell : WebShellNavigationAction.Block);
        if (action == WebShellNavigationAction.AllowInShell && !expectBlank)
        {
            _trackedNavigationId = e.NavigationId;
            _trackedNavigationUrl = e.Uri;
        }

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
            case WebShellNavigationAction.OpenNativeDrop:
                cancel();
                _log.Info($"{source} to /drop: opening the native 小橘传书 window instead.");
                BeginInvoke(() => NativeDropRequested?.Invoke());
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
            return isHttp && uri.Host.Length > 0 ? $"{uri.Scheme}://{uri.Authority}" : $"{uri.Scheme}:";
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
        if (IsDisposed)
        {
            return false;
        }

        if (InvokeRequired)
        {
            return (bool)Invoke(new Func<bool>(TryActivateExisting));
        }

        // IsActive turns false the moment the tray commits another session, before any reset has run.
        if (!_everOpened || !_hasPage || !_sync.IsActive)
        {
            return false;
        }

        ShowInForeground();
        return true;
    }

    /// <summary>
    /// The tray's session ended or changed (sign-out, new sign-in, expired, server switch). The tray's commit
    /// already ended the page session (its epoch is gone); this hides the window and queues the reset that
    /// clears the page cookies.
    /// </summary>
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

        ResetSurface();
        _ = ResetSessionAsync();
    }

    private async Task ResetSessionAsync()
    {
        try
        {
            var outcome = await _sync.ResetAsync();
            _log.Info($"Tray session ended or changed: page session reset ({outcome.Kind}).");
            HandleSyncOutcome(outcome, "reset");
        }
        catch (Exception ex)
        {
            _log.Error("Resetting the page session failed", ex);
            UserWarning?.Invoke($"清除主界面登录状态时出错：{ex.Message}");
        }
    }

    /// <summary>Shows no page of an ended session: the window is emptied and hidden.</summary>
    private static readonly TimeSpan FreezeTimeout = TimeSpan.FromSeconds(5);
    private TaskCompletionSource? _blankReached;

    /// <summary>
    /// Stops the page before its session is retired: navigates to about:blank and waits until that navigation has
    /// completed, so no script or pending request of the old document can change its cookies any more.
    /// </summary>
    private async Task FreezePageAsync()
    {
        if (_webView.CoreWebView2 is not { } core)
        {
            return;
        }

        if (!_expectBlankNavigation && string.Equals(core.Source, "about:blank", StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        var reached = _blankReached ??= new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ResetSurface();
        var finished = await Task.WhenAny(reached.Task, Task.Delay(FreezeTimeout));
        if (finished != reached.Task)
        {
            throw new TimeoutException("主界面页面未能在 5 秒内停止。");
        }

        _log.Info("Page stopped (about:blank) before its session was retired.");
    }

    private void ResetSurface()
    {
        // A reset already on its way to about:blank is not started again (a second Navigate would cancel it).
        if (_webView.CoreWebView2 is { } core
            && !_expectBlankNavigation
            && !string.Equals(core.Source, "about:blank", StringComparison.OrdinalIgnoreCase))
        {
            _expectBlankNavigation = true;
            core.Navigate("about:blank");
        }

        _hasPage = false;
        Hide();
    }

    /// <summary>
    /// Tray exit: while the message loop still runs, does the last read-back (it waits for queued operations
    /// and retries pending clears) with a time limit. When a page renewal or sign-out may not have reached DPAPI,
    /// the user chooses: retry, exit anyway, or cancel the exit (also by closing the prompt).
    /// </summary>
    public async Task<bool> ShutdownAsync()
    {
        if (IsDisposed)
        {
            return true;
        }

        _cookieSyncTimer.Stop();
        while (true)
        {
            var outcome = await _sync.FinalSyncAsync(FinalSyncTimeout);
            _log.Info($"Final cookie sync before exit: {outcome.Kind}.");
            HandleSyncOutcome(outcome, "exit", warnUser: !outcome.BlocksExit && outcome.Kind != WebShellSyncOutcomeKind.TimedOut);
            if (!outcome.BlocksExit)
            {
                break;
            }

            var retry = new TaskDialogButton("重试");
            var exit = new TaskDialogButton("仍然退出");
            var cancel = new TaskDialogButton("取消退出");
            var page = new TaskDialogPage
            {
                Caption = "Mikan Hub",
                Heading = "退出前未能同步登录状态",
                Text = outcome.UserMessage + "\n\n仍然退出时，主界面里的退出登录或凭据更新可能没有同步到本机：下次启动仍会使用本机保存的登录状态，主界面里更新过的凭据不会保存。",
                Icon = TaskDialogIcon.Warning,
                AllowCancel = true,
                Buttons = { retry, exit, cancel },
                DefaultButton = retry,
            };
            var clicked = TaskDialog.ShowDialog(page, TaskDialogStartupLocation.CenterScreen);
            if (clicked == exit)
            {
                _log.Warn($"Exit confirmed without a confirmed final cookie sync ({outcome.Kind}).");
                break;
            }

            if (clicked != retry)
            {
                // "取消退出" or closing the prompt: the app keeps running.
                _log.Info("Exit cancelled in the final cookie sync prompt.");
                if (_everOpened)
                {
                    _cookieSyncTimer.Start();
                }

                return false;
            }
        }

        _exitRequested = true;
        _log.Info("Main window shut down (tray exit).");
        Close();
        return true;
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

    /// <summary>A real (trusted) mouse click at page coordinates through the DevTools protocol.</summary>
    internal async Task E2eClickAsync(double x, double y)
    {
        var core = _webView.CoreWebView2 ?? throw new InvalidOperationException("The main window has no page yet.");
        foreach (var type in new[] { "mousePressed", "mouseReleased" })
        {
            var json = FormattableString.Invariant($"{{\"type\":\"{type}\",\"x\":{x},\"y\":{y},\"button\":\"left\",\"clickCount\":1}}");
            await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", json);
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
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
            _ = RunSyncAsync("hide");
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

            // The InPrivate profile does not apply PreferredColorScheme to pages; a forced theme is also set as
            // the emulated prefers-color-scheme (System keeps Chromium following Windows by itself).
            if (_testSwitches.Theme != WebShellThemePreference.System)
            {
                _ = ApplyEmulatedColorSchemeAsync(core, dark ? "dark" : "light");
            }
        }

        if (theme != _theme)
        {
            _log.Info($"Theme: {theme} (preference {_testSwitches.Theme}).");
            _theme = theme;
        }
    }

    private async Task ApplyEmulatedColorSchemeAsync(CoreWebView2 core, string scheme)
    {
        try
        {
            await core.CallDevToolsProtocolMethodAsync(
                "Emulation.setEmulatedMedia",
                $"{{\"features\":[{{\"name\":\"prefers-color-scheme\",\"value\":\"{scheme}\"}}]}}");
        }
        catch (Exception ex)
        {
            _log.Warn($"Could not apply the {scheme} color scheme to the page: {ex.Message}");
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
