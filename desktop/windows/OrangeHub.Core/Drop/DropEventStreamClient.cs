using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Drop;

public sealed class DropEventStreamClient
{
    private readonly OrangeHubHttpClient _http;

    public TimeSpan InitialReconnectDelay { get; set; } = TimeSpan.FromSeconds(1);
    public TimeSpan MaxReconnectDelay { get; set; } = TimeSpan.FromSeconds(30);
    public TimeSpan HeaderConnectTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public TimeSpan StableConnectionThreshold { get; set; } = TimeSpan.FromSeconds(15);
    public TimeSpan HeartbeatTimeout { get; set; } = TimeSpan.FromSeconds(90);

    public event Action<DropConnectionState>? ConnectionStateChanged;
    public event Action<DropItem>? DropReceived;
    public event Action<string>? ItemDeleted;
    public event Action<string?>? DeviceRemoved;
    public event Action? DevicesChanged;
    public event Action<DateTimeOffset>? HeartbeatObserved;
    /// <summary>The stream got a 401 for the session it connected with (the argument is that session's epoch).</summary>
    public event Action<SessionVersion?>? UnauthorizedEncountered;

    private SessionVersion? _unauthorizedSession;

    public DropEventStreamClient(OrangeHubHttpClient http)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
    }

    public async Task RunAsync(string deviceId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(deviceId))
        {
            throw new ArgumentException("deviceId 不能为空", nameof(deviceId));
        }

        var attempt = 0;
        var currentDelay = InitialReconnectDelay;

        while (!ct.IsCancellationRequested)
        {
            ConnectionStateChanged?.Invoke(attempt == 0 ? DropConnectionState.Connecting : DropConnectionState.Reconnecting);

            var connectedSw = new Stopwatch();
            var outcome = await ConnectOnceAsync(deviceId, () => connectedSw.Start(), ct).ConfigureAwait(false);
            connectedSw.Stop();

            if (outcome == StreamStopReason.Cancelled)
            {
                return;
            }

            if (outcome == StreamStopReason.Unauthorized)
            {
                UnauthorizedEncountered?.Invoke(_unauthorizedSession);
                ConnectionStateChanged?.Invoke(DropConnectionState.Unauthenticated);
                return;
            }

            if (outcome == StreamStopReason.DeviceRemoved)
            {
                ConnectionStateChanged?.Invoke(DropConnectionState.DeviceRemoved);
                return;
            }

            // P2-01: Only reset backoff when connection stayed stable beyond StableConnectionThreshold
            if (connectedSw.Elapsed >= StableConnectionThreshold)
            {
                attempt = 0;
                currentDelay = InitialReconnectDelay;
            }
            else
            {
                attempt++;
            }

            ConnectionStateChanged?.Invoke(DropConnectionState.Reconnecting);

            try
            {
                await Task.Delay(currentDelay, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }

            var doubledMs = currentDelay.TotalMilliseconds * 2;
            currentDelay = TimeSpan.FromMilliseconds(Math.Min(doubledMs, MaxReconnectDelay.TotalMilliseconds));
        }
    }

    private async Task<StreamStopReason> ConnectOnceAsync(
        string deviceId,
        Action onHeadersConnected,
        CancellationToken ct)
    {
        try
        {
            var path = $"/api/drop/events?deviceId={Uri.EscapeDataString(deviceId)}";
            using var req = _http.CreateRequest(HttpMethod.Get, path);
            req.Headers.Accept.Clear();
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
            req.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true };

            // P2-01: Independent bounded timeout for waiting on initial SSE response headers
            using var headerCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            headerCts.CancelAfter(HeaderConnectTimeout);

            using var resp = await _http.SendAsync(
                req,
                HttpCompletionOption.ResponseHeadersRead,
                timeout: Timeout.InfiniteTimeSpan,
                ct: headerCts.Token).ConfigureAwait(false);

            if (resp.StatusCode == HttpStatusCode.Unauthorized)
            {
                // A 401 for credentials that are no longer current (the tray signed in again, or the cookies were
                // rotated or renewed meanwhile) is not the current session expiring: reconnect, which uses the
                // current cookies.
                var used = OrangeHubHttpClient.SessionVersionOf(resp.RequestMessage);
                if (used != _http.GetSessionState().Version)
                {
                    return StreamStopReason.RetryableError;
                }

                _unauthorizedSession = used;
                return StreamStopReason.Unauthorized;
            }

            if (!resp.IsSuccessStatusCode)
            {
                return StreamStopReason.RetryableError;
            }

            onHeadersConnected();
            ConnectionStateChanged?.Invoke(DropConnectionState.Connected);

            await using var stream = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 4096);

            string? eventName = null;
            var dataBuilder = new StringBuilder();

            while (!ct.IsCancellationRequested)
            {
                var line = await ReadLineWithHeartbeatTimeoutAsync(reader, ct).ConfigureAwait(false);
                if (line is null)
                {
                    return StreamStopReason.RetryableError;
                }

                if (line.Length == 0)
                {
                    if (dataBuilder.Length > 0 || !string.IsNullOrEmpty(eventName))
                    {
                        var dispatchedEvent = string.IsNullOrEmpty(eventName) ? "message" : eventName;
                        var payload = dataBuilder.ToString().TrimEnd('\n');
                        eventName = null;
                        dataBuilder.Clear();

                        if (HandleSseFrame(dispatchedEvent, payload, deviceId))
                        {
                            return StreamStopReason.DeviceRemoved;
                        }
                    }
                    continue;
                }

                if (line[0] == ':')
                {
                    HeartbeatObserved?.Invoke(DateTimeOffset.UtcNow);
                    continue;
                }

                var colonIndex = line.IndexOf(':');
                string field;
                string value;
                if (colonIndex < 0)
                {
                    field = line;
                    value = string.Empty;
                }
                else
                {
                    field = line[..colonIndex];
                    value = colonIndex + 1 < line.Length && line[colonIndex + 1] == ' '
                        ? line[(colonIndex + 2)..]
                        : line[(colonIndex + 1)..];
                }

                switch (field)
                {
                    case "event":
                        eventName = value;
                        break;
                    case "data":
                        dataBuilder.Append(value).Append('\n');
                        break;
                    case "retry":
                        if (int.TryParse(value, out var retryMs) && retryMs is >= 100 and <= 60_000)
                        {
                            InitialReconnectDelay = TimeSpan.FromMilliseconds(retryMs);
                        }
                        break;
                }
            }

            return StreamStopReason.Cancelled;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return StreamStopReason.Cancelled;
        }
        catch (OperationCanceledException)
        {
            // HeaderConnectTimeout fired
            return StreamStopReason.RetryableError;
        }
        catch (TimeoutException)
        {
            return StreamStopReason.RetryableError;
        }
        catch
        {
            return StreamStopReason.RetryableError;
        }
    }

    private async Task<string?> ReadLineWithHeartbeatTimeoutAsync(StreamReader reader, CancellationToken ct)
    {
        using var heartbeatCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        heartbeatCts.CancelAfter(HeartbeatTimeout);
        try
        {
            return await reader.ReadLineAsync(heartbeatCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException("SSE 心跳超时，准备重连");
        }
    }

    private bool HandleSseFrame(string eventName, string data, string thisDeviceId)
    {
        if (string.Equals(eventName, "ready", StringComparison.OrdinalIgnoreCase))
        {
            ConnectionStateChanged?.Invoke(DropConnectionState.Connected);
            return false;
        }

        if (string.Equals(eventName, "devices", StringComparison.OrdinalIgnoreCase))
        {
            DevicesChanged?.Invoke();
            return false;
        }

        if (string.Equals(eventName, "device_removed", StringComparison.OrdinalIgnoreCase))
        {
            string? removedId = null;
            if (!string.IsNullOrWhiteSpace(data))
            {
                try
                {
                    using var doc = JsonDocument.Parse(data);
                    if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                        doc.RootElement.TryGetProperty("deviceId", out var idEl) &&
                        idEl.ValueKind == JsonValueKind.String)
                    {
                        removedId = idEl.GetString();
                    }
                }
                catch (JsonException)
                {
                    // Treat malformed device_removed payload conservatively as current device removed
                }
            }

            if (string.IsNullOrEmpty(removedId) || string.Equals(removedId, thisDeviceId, StringComparison.Ordinal))
            {
                DeviceRemoved?.Invoke(removedId ?? thisDeviceId);
                return true;
            }

            DevicesChanged?.Invoke();
            return false;
        }

        if (string.Equals(eventName, "delete", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(eventName, "drop-delete", StringComparison.OrdinalIgnoreCase))
        {
            if (!string.IsNullOrWhiteSpace(data))
            {
                try
                {
                    using var doc = JsonDocument.Parse(data);
                    if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                        doc.RootElement.TryGetProperty("id", out var idEl) &&
                        idEl.ValueKind == JsonValueKind.String)
                    {
                        var deletedId = idEl.GetString();
                        if (!string.IsNullOrWhiteSpace(deletedId))
                        {
                            ItemDeleted?.Invoke(deletedId);
                        }
                    }
                }
                catch (JsonException)
                {
                    // Ignore malformed delete payload
                }
            }
            return false;
        }

        if (string.Equals(eventName, "drop", StringComparison.OrdinalIgnoreCase))
        {
            if (!string.IsNullOrWhiteSpace(data))
            {
                try
                {
                    var item = DropClient.ParseItemResponse(data);
                    if (!string.IsNullOrWhiteSpace(item.Id))
                    {
                        DropReceived?.Invoke(item);
                    }
                }
                catch (JsonException)
                {
                    // Ignore malformed drop payload
                }
            }
        }

        return false;
    }

    private enum StreamStopReason
    {
        Cancelled,
        RetryableError,
        Unauthorized,
        DeviceRemoved
    }
}
