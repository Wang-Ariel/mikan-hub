using OrangeHub.Core.Config;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Shell;

/// <summary>
/// Shared context passed to future full-desktop modules (WebView2 Main Window, Cloud Photos,
/// Local Folder Auto-Backup Worker, Family Hub Square) so they seamlessly reuse the exact same
/// OrangeHub.Core configuration, DPAPI session, and CookieContainer without duplicating auth.
/// </summary>
public sealed record MainShellContext(
    IConfigStore ConfigStore,
    OrangeHubHttpClient HttpClient
);

/// <summary>
/// Extension slot for a full-desktop UI surface (e.g., Phase 2 system-built-in WebView2 host window).
/// </summary>
public interface IWebShellSurface
{
    string ModuleId { get; }
    string DisplayTitle { get; }
    Task OpenRouteAsync(string relativeRoute, MainShellContext context, CancellationToken ct = default);
}

/// <summary>
/// Optional lifecycle hooks of a main surface, driven by the tray.
/// </summary>
public interface IWebShellSurfaceLifecycle
{
    /// <summary>Shows an already created window in the foreground; false when none has been opened yet.</summary>
    bool TryActivateExisting();

    /// <summary>The tray's session ended or changed: end the web session and hide or reset the window.</summary>
    void OnTraySignedOut();

    /// <summary>
    /// The app is exiting: while the message loop still runs, flush the session state (asking the user when
    /// that cannot be confirmed), then close the window and release the web engine. False when the user
    /// cancelled the exit (the window keeps running).
    /// </summary>
    Task<bool> ShutdownAsync();
}

/// <summary>
/// Extension slot for future background desktop services (e.g., local folder auto-backup worker).
/// </summary>
public interface IBackgroundSyncWorker : IAsyncDisposable
{
    string WorkerId { get; }
    string DisplayName { get; }
    Task StartAsync(MainShellContext context, CancellationToken ct = default);
    Task StopAsync(CancellationToken ct = default);
}

/// <summary>
/// Host abstraction registered in OrangeHub.App for full Windows desktop extensibility.
/// Phase 1 registers zero unfinished UI modules so no placeholder buttons clutter the tray menu;
/// Phase 2+ simply registers a WebView2 surface and background workers into this host.
/// </summary>
public interface IMainShellHost : IAsyncDisposable
{
    bool HasMainSurface { get; }
    IReadOnlyList<IBackgroundSyncWorker> BackgroundWorkers { get; }
    void RegisterMainSurface(IWebShellSurface surface);
    void RegisterBackgroundWorker(IBackgroundSyncWorker worker);
    Task OpenMainShellAsync(string relativeRoute = "/", CancellationToken ct = default);
    Task StartBackgroundWorkersAsync(CancellationToken ct = default);
    Task StopBackgroundWorkersAsync(CancellationToken ct = default);
}
