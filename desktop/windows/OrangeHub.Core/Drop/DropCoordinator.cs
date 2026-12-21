using OrangeHub.Core.Config;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Drop;

/// <summary>
/// High-level runtime coordinator for Orange Drop ("小橘传书"):
/// registers the current device, maintains the SSE stream, suppresses echo items,
/// downloads incoming files atomically, and surfaces clean events to the native tray UI.
/// </summary>
public sealed class DropCoordinator : IDisposable
{
    private readonly IConfigStore _configStore;
    private readonly OrangeHubHttpClient _http;
    private readonly DropClient _dropClient;
    private readonly DropEventStreamClient _streamClient;
    private readonly EchoDeduplicator _deduplicator;
    private readonly object _sync = new();

    private CancellationTokenSource? _runCts;
    private Task? _streamTask;
    private DropConnectionState _state = DropConnectionState.Unauthenticated;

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
        _streamClient.DropReceived += OnRawDropReceived;
        _streamClient.ItemDeleted += id => ItemDeleted?.Invoke(id);
        _streamClient.DeviceRemoved += id => DeviceRemoved?.Invoke(id);
        _streamClient.DevicesChanged += () => DevicesChanged?.Invoke();
    }

    public DropClient DropClient => _dropClient;
    public DropEventStreamClient StreamClient => _streamClient;
    public EchoDeduplicator Deduplicator => _deduplicator;
    public DropConnectionState State
    {
        get { lock (_sync) return _state; }
    }

    public event Action<DropConnectionState>? ConnectionStateChanged;
    public event Action<IncomingDropNotification>? IncomingDropReady;
    public event Action<string>? ItemDeleted;
    public event Action<string?>? DeviceRemoved;
    public event Action? DevicesChanged;

    public async Task StartAsync(CancellationToken ct = default)
    {
        Stop();

        var config = _configStore.Load();
        if (string.IsNullOrWhiteSpace(config.ServerUrl) || !_http.HasSessionCookies)
        {
            SetState(DropConnectionState.Unauthenticated);
            return;
        }

        _http.SetServerUrl(config.ServerUrl, clearCookiesIfChanged: false);
        SetState(DropConnectionState.Connecting);

        try
        {
            await _dropClient.RegisterDeviceAsync(config.DeviceId, config.DeviceName, ct).ConfigureAwait(false);
        }
        catch (ApiException ex) when (ex.StatusCode == System.Net.HttpStatusCode.Unauthorized)
        {
            SetState(DropConnectionState.Unauthenticated);
            return;
        }

        var cts = new CancellationTokenSource();
        lock (_sync)
        {
            _runCts = cts;
            _streamTask = Task.Run(() => _streamClient.RunAsync(config.DeviceId, cts.Token), CancellationToken.None);
        }
    }

    public void Stop()
    {
        CancellationTokenSource? cts;
        lock (_sync)
        {
            cts = _runCts;
            _runCts = null;
            _streamTask = null;
        }

        if (cts is not null)
        {
            try { cts.Cancel(); } catch { }
            cts.Dispose();
        }
    }

    public async Task<DropDeviceList> FetchDevicesAsync(CancellationToken ct = default)
    {
        var config = _configStore.Load();
        return await _dropClient.GetDevicesAsync(config.DeviceId, ct).ConfigureAwait(false);
    }

    public async Task<DropItem> SendTextAsync(DropTarget target, string text, CancellationToken ct = default)
    {
        var config = _configStore.Load();
        var item = await _dropClient.SendTextAsync(config.DeviceId, target, text, ct).ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(item.Id))
        {
            _deduplicator.Remember(item.Id);
        }

        config.LastTarget = target.ToSaved();
        _configStore.Save(config);
        return item;
    }

    public async Task<DropItem> SendFileAsync(DropTarget target, string filePath, CancellationToken ct = default)
    {
        var config = _configStore.Load();
        var item = await _dropClient.SendFileAsync(config.DeviceId, target, filePath, ct).ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(item.Id))
        {
            _deduplicator.Remember(item.Id);
        }

        config.LastTarget = target.ToSaved();
        _configStore.Save(config);
        return item;
    }

    public async Task<DropItem> SendBytesAsync(DropTarget target, byte[] data, string filename, string? mimeType = null, CancellationToken ct = default)
    {
        var config = _configStore.Load();
        var item = await _dropClient.SendBytesAsync(config.DeviceId, target, data, filename, mimeType, ct).ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(item.Id))
        {
            _deduplicator.Remember(item.Id);
        }

        config.LastTarget = target.ToSaved();
        _configStore.Save(config);
        return item;
    }

    private void OnStreamStateChanged(DropConnectionState next)
    {
        SetState(next);
    }

    private void SetState(DropConnectionState next)
    {
        lock (_sync)
        {
            if (_state == next) return;
            _state = next;
        }
        ConnectionStateChanged?.Invoke(next);
    }

    private void OnRawDropReceived(DropItem item)
    {
        var config = _configStore.Load();

        // Ignore items originated by this device unless explicitly targeted back to this device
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

        // Only handle items targeted to this device or broadly to this user (no specific toDeviceId)
        if (!string.IsNullOrWhiteSpace(item.ToDeviceId) &&
            !string.Equals(item.ToDeviceId, config.DeviceId, StringComparison.Ordinal))
        {
            return;
        }

        if (!_deduplicator.TryMarkSeen(item.Id))
        {
            return;
        }

        _ = Task.Run(() => ProcessIncomingItemAsync(item, config));
    }

    private async Task ProcessIncomingItemAsync(DropItem item, AppConfig config)
    {
        if (item.IsText || !config.AutoDownloadFiles)
        {
            IncomingDropReady?.Invoke(new IncomingDropNotification(item));
            return;
        }

        try
        {
            var localPath = await _dropClient.DownloadItemFileAsync(item, config.DownloadDirectory, CancellationToken.None)
                .ConfigureAwait(false);
            IncomingDropReady?.Invoke(new IncomingDropNotification(item, LocalFilePath: localPath));
        }
        catch (Exception ex)
        {
            IncomingDropReady?.Invoke(new IncomingDropNotification(item, DownloadError: ex.Message));
        }
    }

    public void Dispose()
    {
        Stop();
    }
}
