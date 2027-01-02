using OrangeHub.Core.Config;
using OrangeHub.Core.Http;
using OrangeHub.Core.Shell;

namespace OrangeHub.App.Shell;

/// <summary>
/// Concrete Phase 2+ extension host for the full Mikan Hub Windows desktop shell.
/// Holds the exact OrangeHub.Core config & authenticated HttpClient/CookieContainer so future
/// modules (system WebView2 main window, local folder auto-backup worker, cloud photos) plug in
/// cleanly without rewriting authentication or tray infrastructure.
/// </summary>
public sealed class MainShellHost : IMainShellHost
{
    private readonly MainShellContext _context;
    private readonly List<IBackgroundSyncWorker> _workers = new();
    private readonly HashSet<string> _runningWorkerIds = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _workerLifecycleGate = new(1, 1);
    private readonly object _sync = new();
    private IWebShellSurface? _mainSurface;

    public MainShellHost(IConfigStore configStore, OrangeHubHttpClient httpClient)
    {
        _context = new MainShellContext(
            configStore ?? throw new ArgumentNullException(nameof(configStore)),
            httpClient ?? throw new ArgumentNullException(nameof(httpClient)));
    }

    public MainShellContext Context => _context;

    public bool HasMainSurface
    {
        get { lock (_sync) return _mainSurface is not null; }
    }

    public bool AreBackgroundWorkersRunning
    {
        get { lock (_sync) return _runningWorkerIds.Count > 0; }
    }

    public string MainSurfaceTitle
    {
        get { lock (_sync) return _mainSurface?.DisplayTitle ?? "打开 Mikan Hub 主界面"; }
    }

    public IReadOnlyList<IBackgroundSyncWorker> BackgroundWorkers
    {
        get { lock (_sync) return _workers.ToArray(); }
    }

    public void RegisterMainSurface(IWebShellSurface surface)
    {
        ArgumentNullException.ThrowIfNull(surface);
        lock (_sync)
        {
            _mainSurface = surface;
        }
    }

    public void RegisterBackgroundWorker(IBackgroundSyncWorker worker)
    {
        ArgumentNullException.ThrowIfNull(worker);
        lock (_sync)
        {
            if (_workers.Any(w => string.Equals(w.WorkerId, worker.WorkerId, StringComparison.Ordinal)))
            {
                return;
            }
            _workers.Add(worker);
        }
    }

    public async Task OpenMainShellAsync(string relativeRoute = "/", CancellationToken ct = default)
    {
        IWebShellSurface? surface;
        lock (_sync)
        {
            surface = _mainSurface;
        }

        if (surface is null)
        {
            throw new InvalidOperationException("尚未注册主界面模块（Phase 2 WebView2 扩展壳槽位）");
        }

        await surface.OpenRouteAsync(relativeRoute, _context, ct).ConfigureAwait(false);
    }

    /// <summary>Brings an already opened main window to the foreground; false when there is none.</summary>
    public bool TryActivateMainSurface() => CurrentLifecycle()?.TryActivateExisting() ?? false;

    /// <summary>Tells the main surface the tray signed out so the web session is cleared too.</summary>
    public void NotifyTraySignedOut() => CurrentLifecycle()?.OnTraySignedOut();

    /// <summary>Flushes and closes the main surface for good (tray exit only); false when the user cancelled.</summary>
    public Task<bool> ShutdownMainSurfaceAsync() => CurrentLifecycle()?.ShutdownAsync() ?? Task.FromResult(true);

    private IWebShellSurfaceLifecycle? CurrentLifecycle()
    {
        lock (_sync)
        {
            return _mainSurface as IWebShellSurfaceLifecycle;
        }
    }

    public async Task StartBackgroundWorkersAsync(CancellationToken ct = default)
    {
        await _workerLifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            IBackgroundSyncWorker[] pending;
            lock (_sync)
            {
                pending = _workers.Where(w => !_runningWorkerIds.Contains(w.WorkerId)).ToArray();
            }

            foreach (var worker in pending)
            {
                // P2-07: Only mark worker running AFTER StartAsync succeeds so failures can be retried cleanly
                await worker.StartAsync(_context, ct).ConfigureAwait(false);
                lock (_sync)
                {
                    _runningWorkerIds.Add(worker.WorkerId);
                }
            }
        }
        finally
        {
            _workerLifecycleGate.Release();
        }
    }

    public async Task StopBackgroundWorkersAsync(CancellationToken ct = default)
    {
        await _workerLifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            IBackgroundSyncWorker[] running;
            lock (_sync)
            {
                running = _workers.Where(w => _runningWorkerIds.Contains(w.WorkerId)).ToArray();
            }

            foreach (var worker in running)
            {
                // P2-07: Only clear running state AFTER StopAsync completes
                await worker.StopAsync(ct).ConfigureAwait(false);
                lock (_sync)
                {
                    _runningWorkerIds.Remove(worker.WorkerId);
                }
            }
        }
        finally
        {
            _workerLifecycleGate.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        await StopBackgroundWorkersAsync().ConfigureAwait(false);
        foreach (var worker in BackgroundWorkers)
        {
            await worker.DisposeAsync().ConfigureAwait(false);
        }
        _workerLifecycleGate.Dispose();
    }
}
