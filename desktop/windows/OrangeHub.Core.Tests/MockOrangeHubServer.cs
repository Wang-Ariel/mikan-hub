using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace OrangeHub.Core.Tests;

public sealed record MockHttpRequest(
    string Method,
    string PathAndQuery,
    string Path,
    IReadOnlyDictionary<string, string> Query,
    IReadOnlyDictionary<string, string> Headers,
    byte[] BodyBytes
)
{
    public string BodyText => Encoding.UTF8.GetString(BodyBytes);
    public string? GetHeader(string name) => Headers.TryGetValue(name, out var v) ? v : null;
}

public sealed class MockRawResponseContext
{
    private readonly NetworkStream _stream;

    public MockRawResponseContext(NetworkStream stream)
    {
        _stream = stream;
    }

    public async Task WriteJsonAsync(int statusCode, string reason, string json, IEnumerable<(string Name, string Value)>? extraHeaders = null)
    {
        var body = Encoding.UTF8.GetBytes(json);
        var sb = new StringBuilder();
        sb.Append($"HTTP/1.1 {statusCode} {reason}\r\n");
        sb.Append("Content-Type: application/json; charset=utf-8\r\n");
        sb.Append($"Content-Length: {body.Length}\r\n");
        sb.Append("Connection: close\r\n");
        if (extraHeaders is not null)
        {
            foreach (var (name, value) in extraHeaders)
            {
                sb.Append($"{name}: {value}\r\n");
            }
        }
        sb.Append("\r\n");
        var headerBytes = Encoding.ASCII.GetBytes(sb.ToString());
        await _stream.WriteAsync(headerBytes).ConfigureAwait(false);
        await _stream.WriteAsync(body).ConfigureAwait(false);
        await _stream.FlushAsync().ConfigureAwait(false);
    }

    public async Task WriteBytesAsync(
        int statusCode,
        string reason,
        byte[] body,
        string contentType = "application/octet-stream",
        long? overrideContentLength = null,
        IEnumerable<(string Name, string Value)>? extraHeaders = null)
    {
        var declaredLen = overrideContentLength ?? body.Length;
        var sb = new StringBuilder();
        sb.Append($"HTTP/1.1 {statusCode} {reason}\r\n");
        sb.Append($"Content-Type: {contentType}\r\n");
        sb.Append($"Content-Length: {declaredLen}\r\n");
        sb.Append("Connection: close\r\n");
        if (extraHeaders is not null)
        {
            foreach (var (name, value) in extraHeaders)
            {
                sb.Append($"{name}: {value}\r\n");
            }
        }
        sb.Append("\r\n");
        var headerBytes = Encoding.ASCII.GetBytes(sb.ToString());
        await _stream.WriteAsync(headerBytes).ConfigureAwait(false);
        if (body.Length > 0)
        {
            await _stream.WriteAsync(body).ConfigureAwait(false);
        }
        await _stream.FlushAsync().ConfigureAwait(false);
    }

    public async Task BeginSseAsync()
    {
        const string header =
            "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/event-stream; charset=utf-8\r\n" +
            "Cache-Control: no-store\r\n" +
            "Connection: close\r\n\r\n";
        var bytes = Encoding.ASCII.GetBytes(header);
        await _stream.WriteAsync(bytes).ConfigureAwait(false);
        await _stream.FlushAsync().ConfigureAwait(false);
    }

    public async Task WriteSseRawAsync(string text, CancellationToken ct = default)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        await _stream.WriteAsync(bytes, ct).ConfigureAwait(false);
        await _stream.FlushAsync(ct).ConfigureAwait(false);
    }
}

/// <summary>
/// Lightweight deterministic local TCP HTTP/1.1 + SSE mock server for end-to-end OrangeHub.Core tests.
/// Supports real Set-Cookie/Cookie exchange, multipart bodies, chunked SSE streaming,
/// mid-stream disconnects, and intentionally truncated Content-Length downloads.
/// </summary>
public sealed class MockOrangeHubServer : IAsyncDisposable
{
    private readonly TcpListener _listener;
    private readonly Func<MockHttpRequest, MockRawResponseContext, CancellationToken, Task> _handler;
    private readonly CancellationTokenSource _cts = new();
    private readonly Task _acceptLoop;
    private readonly ConcurrentBag<Task> _activeConnections = new();

    public string BaseUrl { get; }
    public ConcurrentQueue<MockHttpRequest> ReceivedRequests { get; } = new();

    public MockOrangeHubServer(Func<MockHttpRequest, MockRawResponseContext, CancellationToken, Task> handler)
    {
        _handler = handler ?? throw new ArgumentNullException(nameof(handler));
        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start();
        var port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        BaseUrl = $"http://127.0.0.1:{port}";
        _acceptLoop = Task.Run(() => AcceptLoopAsync(_cts.Token));
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var client = await _listener.AcceptTcpClientAsync(ct).ConfigureAwait(false);
                var task = Task.Run(() => HandleClientAsync(client, ct), CancellationToken.None);
                _activeConnections.Add(task);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (SocketException)
            {
                return;
            }
            catch
            {
                // Ignore transient accept errors during shutdown
            }
        }
    }

    private async Task HandleClientAsync(TcpClient client, CancellationToken ct)
    {
        using (client)
        {
            client.NoDelay = true;
            await using var stream = client.GetStream();
            try
            {
                var req = await ReadHttpRequestAsync(stream, ct).ConfigureAwait(false);
                if (req is null) return;
                ReceivedRequests.Enqueue(req);
                var ctx = new MockRawResponseContext(stream);
                await _handler(req, ctx, ct).ConfigureAwait(false);
            }
            catch
            {
                // Connection closed by test or client
            }
        }
    }

    private static async Task<MockHttpRequest?> ReadHttpRequestAsync(NetworkStream stream, CancellationToken ct)
    {
        using var headerMs = new MemoryStream();
        var oneByte = new byte[1];
        int matchState = 0;

        while (true)
        {
            var n = await stream.ReadAsync(oneByte, ct).ConfigureAwait(false);
            if (n == 0) return null;
            var b = oneByte[0];
            headerMs.WriteByte(b);

            if ((matchState == 0 || matchState == 2) && b == (byte)'\r') matchState++;
            else if ((matchState == 1 || matchState == 3) && b == (byte)'\n') matchState++;
            else matchState = b == (byte)'\r' ? 1 : 0;

            if (matchState == 4) break;
            if (headerMs.Length > 64 * 1024) throw new IOException("Header too large");
        }

        var headerText = Encoding.ASCII.GetString(headerMs.ToArray());
        var lines = headerText.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        if (lines.Length == 0) return null;

        var requestLineParts = lines[0].Split(' ');
        if (requestLineParts.Length < 2) return null;
        var method = requestLineParts[0];
        var pathAndQuery = requestLineParts[1];

        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 1; i < lines.Length; i++)
        {
            var idx = lines[i].IndexOf(':');
            if (idx > 0)
            {
                var key = lines[i][..idx].Trim();
                var val = lines[i][(idx + 1)..].Trim();
                headers[key] = headers.TryGetValue(key, out var existing) ? $"{existing}; {val}" : val;
            }
        }

        byte[] bodyBytes = Array.Empty<byte>();
        if (headers.TryGetValue("Transfer-Encoding", out var te) &&
            te.Contains("chunked", StringComparison.OrdinalIgnoreCase))
        {
            bodyBytes = await ReadChunkedBodyAsync(stream, ct).ConfigureAwait(false);
        }
        else if (headers.TryGetValue("Content-Length", out var clRaw) && int.TryParse(clRaw, out var cl) && cl > 0)
        {
            bodyBytes = new byte[cl];
            var readTotal = 0;
            while (readTotal < cl)
            {
                var r = await stream.ReadAsync(bodyBytes.AsMemory(readTotal, cl - readTotal), ct).ConfigureAwait(false);
                if (r == 0) break;
                readTotal += r;
            }
        }

        var qIdx = pathAndQuery.IndexOf('?');
        var path = qIdx >= 0 ? pathAndQuery[..qIdx] : pathAndQuery;
        var query = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (qIdx >= 0 && qIdx + 1 < pathAndQuery.Length)
        {
            foreach (var part in pathAndQuery[(qIdx + 1)..].Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var eq = part.IndexOf('=');
                if (eq > 0)
                {
                    query[Uri.UnescapeDataString(part[..eq])] = Uri.UnescapeDataString(part[(eq + 1)..]);
                }
                else
                {
                    query[Uri.UnescapeDataString(part)] = string.Empty;
                }
            }
        }

        return new MockHttpRequest(method, pathAndQuery, path, query, headers, bodyBytes);
    }

    private static async Task<byte[]> ReadChunkedBodyAsync(NetworkStream stream, CancellationToken ct)
    {
        using var body = new MemoryStream();
        while (true)
        {
            var sizeLine = await ReadAsciiLineAsync(stream, ct).ConfigureAwait(false);
            if (sizeLine is null) break;
            var semi = sizeLine.IndexOf(';');
            if (semi >= 0) sizeLine = sizeLine[..semi];
            var chunkSize = Convert.ToInt32(sizeLine.Trim(), 16);
            if (chunkSize == 0)
            {
                // Consume trailing CRLF
                await ReadAsciiLineAsync(stream, ct).ConfigureAwait(false);
                break;
            }

            var buf = new byte[chunkSize];
            var offset = 0;
            while (offset < chunkSize)
            {
                var n = await stream.ReadAsync(buf.AsMemory(offset, chunkSize - offset), ct).ConfigureAwait(false);
                if (n == 0) break;
                offset += n;
            }
            body.Write(buf, 0, offset);
            // Consume CRLF after chunk
            await ReadAsciiLineAsync(stream, ct).ConfigureAwait(false);
        }

        return body.ToArray();
    }

    private static async Task<string?> ReadAsciiLineAsync(NetworkStream stream, CancellationToken ct)
    {
        var sb = new StringBuilder();
        var one = new byte[1];
        while (true)
        {
            var n = await stream.ReadAsync(one, ct).ConfigureAwait(false);
            if (n == 0) return sb.Length > 0 ? sb.ToString() : null;
            if (one[0] == (byte)'\n')
            {
                if (sb.Length > 0 && sb[^1] == '\r') sb.Length--;
                return sb.ToString();
            }
            sb.Append((char)one[0]);
        }
    }

    public async ValueTask DisposeAsync()
    {
        try { _cts.Cancel(); } catch { }
        try { _listener.Stop(); } catch { }
        try { await _acceptLoop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
        try { await Task.WhenAll(_activeConnections).WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
        _cts.Dispose();
    }
}
