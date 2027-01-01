using System.Collections.Concurrent;
using System.Net;
using OrangeHub.Core.Config;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Drop;

/// <summary>
/// High-level runtime coordinator for Orange Drop ("小橘传书"):
/// registers the current device with backoff retry, maintains the SSE stream,
/// invalidates auth cleanly on 401, suppresses echo items, cancels in-flight downloads
/// on Stop(), and never misreports a delivered send as failed if local preference save fails.
/// </summary>
public sealed class DropCoordinator : IDisposable
{
    private readonly IConfigStore _configStore;
    private readonly OrangeHubHttpClient _http;
    private readonly DropClient _dropClient;
    private readonly DropEventStreamClient _streamClient;
    private readonly EchoDeduplicator _deduplicator;
    private readonly object _sync = new();
    private readonly ConcurrentDictionary<int, Task> _inflightDownloads = new();

    private CancellationTokenSource? _runCts;
    private Task? _supervisorTask;
    private long _generation;
    private DropConnectionState _state = DropConnectionState.Unauthenticated;
    private string? _lastStatusDetail;

    public TimeSpan InitialRegisterRetryDelay { get; set; } = TimeSpan.FromSeconds(2);
    public TimeSpan MaxRegisterRetryDelay { get; set; } = TimeSpan.FromSeconds(30);

    public DropCoordinator(
        IConfigStore configStore,
        OrangeHubHttpClient http,
        EchoDeduplicator? deduplicator = null)
    {
        _configStore = configStore ?? throw new ArgumentNullException(nameof(configStore));
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _dropClient = new DropClient(http);
        _streamClient = new DropEventStreamClient(http);
        _deduplicator = deduplicator ?? new EchoDeduplicator();

        _streamClient.ConnectionStateChanged += OnStreamStateChanged;
        _streamClient.UnauthorizedEncountered += OnUnauthorized;
        // The server removed the sign-in cookie in a response: the client already ended the session.
        _http.SessionEndedByServer += EndAuthenticatedRun;
        _streamClient.DropReceived += OnRawDropReceived;
        _streamClient.ItemDeleted += id => ItemDeleted?.Invoke(id);
        _streamClient.DeviceRemoved += id => DeviceRemoved?.Invoke(id);
        _streamClient.DevicesChanged += () => DevicesChanged?.Invoke();
        _http.NonFatalWarning += msg => NonFatalWarning?.Invoke(msg);
    }

    public DropClient DropClient => _dropClient;
    public DropEventStreamClient StreamClient => _streamClient;
    public EchoDeduplicator Deduplicator => _deduplicator;

    public DropConnectionState State
    {
        get { lock (_sync) return _state; }
    }

    public string? LastStatusDetail
    {
        get { lock (_sync) return _lastStatusDetail; }
    }

    public event Action<DropConnectionState>? ConnectionStateChanged;
    public event Action<IncomingDropNotification>? IncomingDropReady;
    public event Action<string>? ItemDeleted;
    public event Action<string?>? DeviceRemoved;
    public event Action? DevicesChanged;
    public event Action<string?>? AuthenticationExpired;
    public event Action<string>? NonFatalWarning;

    public Task StartAsync(CancellationToken ct = default)
    {
        Stop();

        var config = _configStore.Load();
        if (string.IsNullOrWhiteSpace(config.ServerUrl) || !_http.HasSessionCookies)
        {
            SetState(DropConnectionState.Unauthenticated, "尚未登录");
            return Task.CompletedTask;
        }

        _http.SetServerUrl(config.ServerUrl, clearCookiesIfChanged: false);
        SetState(DropConnectionState.Connecting, "正在登记本机并建立实时连接…");

        var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        long gen;
        lock (_sync)
        {
            gen = ++_generation;
            _runCts = cts;
            _supervisorTask = Task.Run(() => RunSupervisorLoopAsync(config, gen, cts.Token), CancellationToken.None);
        }

        return Task.CompletedTask;
    }

    public void Stop()
    {
        CancellationTokenSource? cts;
        lock (_sync)
        {
            _generation++;
            cts = _runCts;
            _runCts = null;
            _supervisorTask = null;
        }

        if (cts is not null)
        {
            try { cts.Cancel(); } catch { }
            cts.Dispose();
        }
    }

    public async Task StopAndWaitAsync(TimeSpan timeout)
    {
        Task? supervisor;
        Task[] downloads;
        lock (_sync)
        {
            supervisor = _supervisorTask;
        }
        Stop();
        downloads = _inflightDownloads.Values.ToArray();

        var all = new List<Task>();
        if (supervisor is not null) all.Add(supervisor);
        all.AddRange(downloads);

        if (all.Count > 0)
        {
            try
            {
                await Task.WhenAll(all).WaitAsync(timeout).ConfigureAwait(false);
            }
            catch
            {
                // Bounded wait during shutdown
            }
        }
    }

    public async Task<DropDeviceList> FetchDevicesAsync(CancellationToken ct = default)
    {
        var config = _configStore.Load();
        try
        {
            return await _dropClient.GetDevicesAsync(config.DeviceId, ct).ConfigureAwait(false);
        }
        catch (ApiException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            HandleUnauthorized(ex.RequestSession);
            throw;
        }
    }

    public async Task<DropItem> SendTextAsync(DropTarget target, string text, CancellationToken ct = default)
    {
        var config = _configStore.Load();
        using var linked = CreateLinkedOperationCts(ct);
        DropItem item;
        try
        {
            item = await _dropClient.SendTextAsync(config.DeviceId, target, text, linked.Token).ConfigureAwait(false);
        }
        catch (ApiException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            HandleUnauthorized(ex.RequestSession);
            throw;
        }

        RecordDeliveredAndPersistPreference(item, config, target);
        return item;
    }

    public async Task<DropItem> SendFileAsync(DropTarget target, string filePath, CancellationToken ct = default)
    {
        var config = _configStore.Load();
        using var linked = CreateLinkedOperationCts(ct);
        DropItem item;
        try
        {
            item = await _dropClient.SendFileAsync(config.DeviceId, target, filePath, linked.Token).ConfigureAwait(false);
        }
        catch (ApiException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            HandleUnauthorized(ex.RequestSession);
            throw;
        }

        RecordDeliveredAndPersistPreference(item, config, target);
        return item;
    }

    public async Task<DropItem> SendBytesAsync(DropTarget target, byte[] data, string filename, string? mimeType = null, CancellationToken ct = default)
    {
        var config = _configStore.Load();
        using var linked = CreateLinkedOperationCts(ct);
        DropItem item;
        try
        {
            item = await _dropClient.SendBytesAsync(config.DeviceId, target, data, filename, mimeType, linked.Token).ConfigureAwait(false);
        }
        catch (ApiException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            HandleUnauthorized(ex.RequestSession);
            throw;
        }

        RecordDeliveredAndPersistPreference(item, config, target);
        return item;
    }

    private CancellationTokenSource CreateLinkedOperationCts(CancellationToken callerToken)
    {
        lock (_sync)
        {
            if (_runCts is null || _runCts.IsCancellationRequested)
            {
                throw new OperationCanceledException("小橘传书未运行或已停止，已取消本次发送。", callerToken);
            }
            return CancellationTokenSource.CreateLinkedTokenSource(callerToken, _runCts.Token);
        }
    }

    private async Task RunSupervisorLoopAsync(AppConfig config, long generation, CancellationToken ct)
    {
        var retryDelay = InitialRegisterRetryDelay;

        // Waits before the next registration attempt (exponential backoff); false when the run was stopped.
        async Task<bool> BackOffAsync()
        {
            try
            {
                await Task.Delay(retryDelay, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return false;
            }

            retryDelay = TimeSpan.FromMilliseconds(Math.Min(retryDelay.TotalMilliseconds * 2, MaxRegisterRetryDelay.TotalMilliseconds));
            return true;
        }

        // P1-05 & P1-07: Register with exponential backoff retry; strictly abort if Stop() incremented generation or cancelled ct
        while (!ct.IsCancellationRequested && IsCurrentGeneration(generation))
        {
            try
            {
                await _dropClient.RegisterDeviceAsync(config.DeviceId, config.DeviceName, ct).ConfigureAwait(false);
                break;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (ApiException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
            {
                if (!IsCurrentGeneration(generation) || HandleUnauthorized(ex.RequestSession)
                    || !IsReplacedWithinSameSignIn(ex.RequestSession))
                {
                    return;
                }

                // Review R6-01: the 401 answered cookies this same sign-in has replaced since (an adopted renewal or
                // a rotation); the current cookies register again after the usual backoff.
                SetState(DropConnectionState.Reconnecting, "登录凭据已更新，正在重新登记设备…");
                if (!await BackOffAsync().ConfigureAwait(false))
                {
                    return;
                }
            }
            catch (Exception ex)
            {
                if (ct.IsCancellationRequested || !IsCurrentGeneration(generation))
                {
                    return;
                }

                SetState(DropConnectionState.Reconnecting, $"设备登记失败（{ex.Message}），正在自动重试…");
                NonFatalWarning?.Invoke($"设备登记失败，将在 {retryDelay.TotalSeconds:F0} 秒后自动重试：{ex.Message}");

                if (!await BackOffAsync().ConfigureAwait(false))
                {
                    return;
                }
            }
        }

        if (ct.IsCancellationRequested || !IsCurrentGeneration(generation))
        {
            return;
        }

        try
        {
            await _streamClient.RunAsync(config.DeviceId, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Clean shutdown
        }
        catch (Exception ex)
        {
            if (IsCurrentGeneration(generation))
            {
                SetState(DropConnectionState.Reconnecting, $"实时连接异常：{ex.Message}");
                NonFatalWarning?.Invoke($"实时连接意外中断：{ex.Message}");
            }
        }
    }

    // P1-08: Never turn an already-delivered item into an error if local preference save fails
    private void RecordDeliveredAndPersistPreference(DropItem item, AppConfig config, DropTarget target)
    {
        if (!string.IsNullOrWhiteSpace(item.Id))
        {
            _deduplicator.Remember(item.Id);
        }

        try
        {
            config.LastTarget = target.ToSaved();
            _configStore.Save(config);
        }
        catch (Exception ex)
        {
            NonFatalWarning?.Invoke($"内容已成功发送，但记住上次发送目标失败：{ex.Message}");
        }
    }

    private bool IsCurrentGeneration(long generation)
    {
        lock (_sync) return _generation == generation;
    }

    private void OnStreamStateChanged(DropConnectionState next)
    {
        SetState(next, null);
    }

    private void OnUnauthorized(SessionVersion? used) => HandleUnauthorized(used);

    /// <summary>
    /// A 401 ends the session only while the credentials its request used are current (reviews R4-02, R5-03): a
    /// late 401 of an earlier session, or of cookies replaced since by a rotation or an adopted renewal, changes
    /// nothing, so it can never clear newer credentials.
    /// </summary>
    private bool HandleUnauthorized(SessionVersion? used)
    {
        var handling = _http.InvalidateSessionOnUnauthorized(used);
        if (!handling.Invalidated)
        {
            return false;
        }

        EndAuthenticatedRun(handling.CleanupWarning);
        return true;
    }

    /// <summary>The request's sign-in is still the current one, with newer cookies (a renewal or a rotation).</summary>
    private bool IsReplacedWithinSameSignIn(SessionVersion? used) =>
        used is { } version && _http.GetSessionState() is var now
        && now.Epoch == version.Epoch && now.Revision != version.Revision && _http.HasSessionCookies;

    private void EndAuthenticatedRun(string? cleanupWarning)
    {
        Stop();
        SetState(DropConnectionState.Unauthenticated, "登录状态已失效，请重新登录");
        AuthenticationExpired?.Invoke(cleanupWarning);
    }

    private void SetState(DropConnectionState next, string? detail)
    {
        lock (_sync)
        {
            if (detail is not null) _lastStatusDetail = detail;
            if (_state == next) return;
            _state = next;
        }
        ConnectionStateChanged?.Invoke(next);
    }

    private void OnRawDropReceived(DropItem item)
    {
        CancellationToken runToken;
        long generation;
        lock (_sync)
        {
            if (_runCts is null || _runCts.IsCancellationRequested) return;
            runToken = _runCts.Token;
            generation = _generation;
        }

        var config = _configStore.Load();

        var isSelfOriginated = !string.IsNullOrWhiteSpace(item.FromDeviceId) &&
                               string.Equals(item.FromDeviceId, config.DeviceId, StringComparison.Ordinal);
        if (isSelfOriginated && !item.ToThisDevice)
        {
            _deduplicator.Remember(item.Id);
            return;
        }

        if (item.Outgoing && !item.Incoming)
        {
            _deduplicator.Remember(item.Id);
            return;
        }

        if (!string.IsNullOrWhiteSpace(item.ToDeviceId) &&
            !string.Equals(item.ToDeviceId, config.DeviceId, StringComparison.Ordinal))
        {
            return;
        }

        if (!_deduplicator.TryMarkSeen(item.Id))
        {
            return;
        }

        var dlTask = Task.Run(() => ProcessIncomingItemAsync(item, config, generation, runToken), CancellationToken.None);
        var key = dlTask.Id;
        _inflightDownloads[key] = dlTask;
        _ = dlTask.ContinueWith(_ => _inflightDownloads.TryRemove(key, out Task? _), TaskScheduler.Default);
    }

    private async Task ProcessIncomingItemAsync(DropItem item, AppConfig config, long generation, CancellationToken ct)
    {
        if (ct.IsCancellationRequested || !IsCurrentGeneration(generation))
        {
            return;
        }

        if (item.IsText || !config.AutoDownloadFiles)
        {
            IncomingDropReady?.Invoke(new IncomingDropNotification(item));
            return;
        }

        try
        {
            // P1-07: Propagate coordinator CancellationToken instead of CancellationToken.None
            var localPath = await _dropClient.DownloadItemFileAsync(item, config.DownloadDirectory, ct)
                .ConfigureAwait(false);
            if (!ct.IsCancellationRequested && IsCurrentGeneration(generation))
            {
                IncomingDropReady?.Invoke(new IncomingDropNotification(item, LocalFilePath: localPath));
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Stop() cancelled in-flight download; .part already removed by AtomicFileDownloader
        }
        catch (ApiException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            if (IsCurrentGeneration(generation))
            {
                HandleUnauthorized(ex.RequestSession);
            }
        }
        catch (Exception ex)
        {
            if (!ct.IsCancellationRequested && IsCurrentGeneration(generation))
            {
                IncomingDropReady?.Invoke(new IncomingDropNotification(item, DownloadError: ex.Message));
            }
        }
    }

    public void Dispose()
    {
        _http.SessionEndedByServer -= EndAuthenticatedRun;
        Stop();
    }
}
