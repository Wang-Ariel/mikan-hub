using System.Diagnostics;
using System.Text;
using System.Text.Json;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class DropSseAndDownloadTests : IDisposable
{
    private readonly string _tempDir;
    private readonly string _downloadDir;

    public DropSseAndDownloadTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Sse-" + Path.GetRandomFileName());
        _downloadDir = Path.Combine(_tempDir, "downloads");
        Directory.CreateDirectory(_tempDir);
        Directory.CreateDirectory(_downloadDir);
    }

    [Fact]
    public void EchoDeduplicator_Enforces30MinTtlAnd500EntryCap()
    {
        var now = new DateTimeOffset(2026, 5, 1, 10, 0, 0, TimeSpan.Zero);
        var dedup = new EchoDeduplicator(TimeSpan.FromMinutes(30), 500, () => now);

        Assert.True(dedup.TryMarkSeen("item-a"));
        Assert.False(dedup.TryMarkSeen("item-a"));

        // Still suppressed at 29m59s
        now = now.AddMinutes(29).AddSeconds(59);
        Assert.False(dedup.TryMarkSeen("item-a"));

        // Allowed again after 30m TTL expires
        now = now.AddSeconds(2);
        Assert.True(dedup.TryMarkSeen("item-a"));

        // 500 cap eviction check
        dedup.Clear();
        for (var i = 0; i < 505; i++)
        {
            Assert.True(dedup.TryMarkSeen($"id-{i}"));
        }
        Assert.Equal(500, dedup.Count);
        Assert.False(dedup.Contains("id-0"));
        Assert.False(dedup.Contains("id-4"));
        Assert.True(dedup.Contains("id-5"));
        Assert.True(dedup.Contains("id-504"));
    }

    [Fact]
    public async Task AtomicDownload_DuplicateNumbering_TruncatedZeroLeftover_And404ZeroLeftover()
    {
        var fullPayload = Encoding.UTF8.GetBytes("ORANGE-HUB-ATOMIC-PAYLOAD-1234567890");
        var truncatedPayload = Encoding.UTF8.GetBytes("PARTIAL-ONLY");

        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/drop/items/good-item/file")
            {
                await ctx.WriteBytesAsync(200, "OK", fullPayload, "text/plain");
                return;
            }
            if (req.Path == "/api/drop/items/truncated-item/file")
            {
                // Declare Content-Length = 500 bytes, but send only 12 bytes and close TCP connection!
                await ctx.WriteBytesAsync(200, "OK", truncatedPayload, "application/octet-stream", overrideContentLength: 500);
                return;
            }
            if (req.Path == "/api/drop/items/missing-item/file")
            {
                await ctx.WriteJsonAsync(404, "Not Found", "{\"error\":\"not_found\",\"message\":\"文件已过期\"}");
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var client = new DropClient(http);

        // 1. Happy path + collision numbering + path traversal sanitization
        var goodItem = new DropItem("good-item", "file", null, "../../notes.txt", "text/plain", fullPayload.Length,
            null, null, null, null, null, null, null, null, false, true, true, 0, 0);

        var path1 = await client.DownloadItemFileAsync(goodItem, _downloadDir);
        var path2 = await client.DownloadItemFileAsync(goodItem, _downloadDir);
        var path3 = await client.DownloadItemFileAsync(goodItem, _downloadDir);

        Assert.Equal(Path.Combine(_downloadDir, "notes.txt"), path1);
        Assert.Equal(Path.Combine(_downloadDir, "notes (1).txt"), path2);
        Assert.Equal(Path.Combine(_downloadDir, "notes (2).txt"), path3);
        Assert.Equal(fullPayload, File.ReadAllBytes(path1));
        Assert.Empty(Directory.GetFiles(_downloadDir, "*.part"));

        // 2. Truncated stream MUST fail and leave ZERO .part or final files
        var truncDir = Path.Combine(_tempDir, "trunc-test");
        var truncItem = new DropItem("truncated-item", "file", null, "broken.bin", "application/octet-stream", 500,
            null, null, null, null, null, null, null, null, false, true, true, 0, 0);

        await Assert.ThrowsAnyAsync<Exception>(() => client.DownloadItemFileAsync(truncItem, truncDir));
        Assert.Empty(Directory.GetFiles(truncDir));

        // 3. 404 MUST throw ApiException(404) and leave ZERO .part or final files
        var missingDir = Path.Combine(_tempDir, "missing-test");
        var missingItem = new DropItem("missing-item", "file", null, "gone.pdf", "application/pdf", 123,
            null, null, null, null, null, null, null, null, false, true, true, 0, 0);

        var apiEx = await Assert.ThrowsAsync<ApiException>(() => client.DownloadItemFileAsync(missingItem, missingDir));
        Assert.Equal(System.Net.HttpStatusCode.NotFound, apiEx.StatusCode);
        Assert.Empty(Directory.GetFiles(missingDir));
    }

    [Fact]
    public async Task SseStream_BackoffReconnect_LiveDropDelete_AndDeviceRemovedStopsLoop()
    {
        var connectTimestamps = new List<long>();
        var sw = Stopwatch.StartNew();
        var attempt = 0;

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path != "/api/drop/events")
            {
                await ctx.WriteJsonAsync(404, "Not Found", "{}");
                return;
            }

            Assert.Equal("dev-sse-1234567890", req.Query["deviceId"]);
            var current = Interlocked.Increment(ref attempt);
            lock (connectTimestamps) connectTimestamps.Add(sw.ElapsedMilliseconds);

            if (current <= 2)
            {
                // First two attempts fail (503) to exercise exponential backoff
                await ctx.WriteJsonAsync(503, "Service Unavailable", "{\"error\":\"retry\"}");
                return;
            }

            await ctx.BeginSseAsync();
            await ctx.WriteSseRawAsync(": ping 1\n\n", ct);
            await ctx.WriteSseRawAsync("event: ready\ndata: {\"ok\":true}\n\n", ct);
            await ctx.WriteSseRawAsync("event: drop\ndata: {\"id\":\"live-text-1\",\"kind\":\"text\",\"text\":\"你好小橘\",\"fromDeviceId\":\"dev-phone\",\"toDeviceId\":\"dev-sse-1234567890\"}\n\n", ct);
            await ctx.WriteSseRawAsync("event: delete\ndata: {\"id\":\"live-text-1\"}\n\n", ct);
            await ctx.WriteSseRawAsync("event: device_removed\ndata: {\"deviceId\":\"dev-sse-1234567890\"}\n\n", ct);
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var streamClient = new DropEventStreamClient(http)
        {
            InitialReconnectDelay = TimeSpan.FromMilliseconds(80),
            MaxReconnectDelay = TimeSpan.FromMilliseconds(400)
        };

        DropItem? receivedDrop = null;
        string? deletedId = null;
        string? removedDeviceId = null;
        var states = new List<DropConnectionState>();
        var heartbeatSeen = false;

        streamClient.ConnectionStateChanged += s => { lock (states) states.Add(s); };
        streamClient.DropReceived += item => receivedDrop = item;
        streamClient.ItemDeleted += id => deletedId = id;
        streamClient.DeviceRemoved += id => removedDeviceId = id;
        streamClient.HeartbeatObserved += _ => heartbeatSeen = true;

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await streamClient.RunAsync("dev-sse-1234567890", cts.Token);

        // Must have attempted 3 connections, backed off between attempts, and STOPPED after device_removed!
        Assert.Equal(3, attempt);
        var gap1 = connectTimestamps[1] - connectTimestamps[0];
        var gap2 = connectTimestamps[2] - connectTimestamps[1];
        Assert.True(gap1 >= 60, $"Expected first backoff >= 60ms, got {gap1}ms");
        Assert.True(gap2 >= gap1, $"Expected exponential backoff gap2 ({gap2}ms) >= gap1 ({gap1}ms)");

        Assert.True(heartbeatSeen);
        Assert.NotNull(receivedDrop);
        Assert.Equal("live-text-1", receivedDrop!.Id);
        Assert.Equal("你好小橘", receivedDrop.Text);
        Assert.Equal("live-text-1", deletedId);
        Assert.Equal("dev-sse-1234567890", removedDeviceId);
        Assert.Equal(DropConnectionState.DeviceRemoved, states[^1]);
    }

    [Fact]
    public async Task CoordinatorEndToEnd_SuppressesOwnEcho_AutoDownloadsIncomingFile_AndDeliversText()
    {
        var fileBytes = Encoding.UTF8.GetBytes("PNG-MOCK-IMAGE-DATA-9999");
        var sseGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}",
                    new[] { ("Set-Cookie", "oh_session=coord-session; Path=/; HttpOnly") });
                return;
            }
            if (req.Path == "/api/drop/devices/register")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"device\":{\"id\":\"dev-coord-00001111\",\"name\":\"PC\",\"platform\":\"windows\",\"online\":true,\"isThis\":true}}");
                return;
            }
            if (req.Path == "/api/drop/items" && req.Method == "POST")
            {
                await ctx.WriteJsonAsync(201, "Created", "{\"item\":{\"id\":\"sent-by-me-1\",\"kind\":\"text\",\"text\":\"out\",\"fromDeviceId\":\"dev-coord-00001111\",\"toDeviceId\":\"dev-phone\"}}");
                return;
            }
            if (req.Path == "/api/drop/items/incoming-img-1/file")
            {
                await ctx.WriteBytesAsync(200, "OK", fileBytes, "image/png");
                return;
            }
            if (req.Path == "/api/drop/events")
            {
                await ctx.BeginSseAsync();
                await ctx.WriteSseRawAsync("event: ready\ndata: {\"ok\":true}\n\n", ct);
                await sseGate.Task.WaitAsync(ct);

                // 1) Echo of own sent item -> MUST be suppressed
                await ctx.WriteSseRawAsync("event: drop\ndata: {\"id\":\"sent-by-me-1\",\"kind\":\"text\",\"text\":\"out\",\"fromDeviceId\":\"dev-coord-00001111\",\"toDeviceId\":\"dev-phone\"}\n\n", ct);

                // 2) Real incoming text -> MUST notify once
                await ctx.WriteSseRawAsync("event: drop\ndata: {\"id\":\"incoming-text-1\",\"kind\":\"text\",\"text\":\"快递码 123456\",\"fromDeviceId\":\"dev-phone\",\"fromDeviceName\":\"iPhone\",\"toDeviceId\":\"dev-coord-00001111\",\"incoming\":true,\"toThisDevice\":true}\n\n", ct);
                // Duplicate push of same ID -> MUST be deduplicated
                await ctx.WriteSseRawAsync("event: drop\ndata: {\"id\":\"incoming-text-1\",\"kind\":\"text\",\"text\":\"快递码 123456\",\"fromDeviceId\":\"dev-phone\",\"fromDeviceName\":\"iPhone\",\"toDeviceId\":\"dev-coord-00001111\",\"incoming\":true,\"toThisDevice\":true}\n\n", ct);

                // 3) Real incoming image -> MUST atomically download into DownloadDirectory
                await ctx.WriteSseRawAsync($"event: drop\ndata: {{\"id\":\"incoming-img-1\",\"kind\":\"image\",\"filename\":\"cat.png\",\"mimeType\":\"image/png\",\"size\":{fileBytes.Length},\"fromDeviceId\":\"dev-phone\",\"toDeviceId\":\"dev-coord-00001111\",\"incoming\":true,\"toThisDevice\":true}}\n\n", ct);

                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var configStore = new JsonConfigStore(_tempDir);
        var cfg = configStore.Load();
        cfg.ServerUrl = server.BaseUrl;
        cfg.DeviceId = "dev-coord-00001111";
        cfg.DeviceName = "PC";
        cfg.DownloadDirectory = _downloadDir;
        configStore.Save(cfg);

        var sessionStore = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(sessionStore, server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"))) { }

        using var coordinator = new DropCoordinator(configStore, http);
        var notifications = new List<IncomingDropNotification>();
        var gotTwo = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        coordinator.IncomingDropReady += n =>
        {
            lock (notifications)
            {
                notifications.Add(n);
                if (notifications.Count >= 2) gotTwo.TrySetResult();
            }
        };

        await coordinator.StartAsync();

        // Send an item first so its ID is recorded in EchoDeduplicator
        var target = new DropTarget(DropTargetKind.Device, "dev-phone", "user-me", "iPhone");
        await coordinator.SendTextAsync(target, "out");
        sseGate.TrySetResult();

        await gotTwo.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Task.Delay(150); // ensure duplicate / echo doesn't arrive asynchronously

        Assert.Equal(2, notifications.Count);

        var textNotif = Assert.Single(notifications, n => n.Item.Id == "incoming-text-1");
        Assert.Equal("快递码 123456", textNotif.Item.Text);

        var imgNotif = Assert.Single(notifications, n => n.Item.Id == "incoming-img-1");
        Assert.Null(imgNotif.DownloadError);
        Assert.NotNull(imgNotif.LocalFilePath);
        Assert.True(File.Exists(imgNotif.LocalFilePath));
        Assert.Equal(fileBytes, File.ReadAllBytes(imgNotif.LocalFilePath!));
        Assert.Empty(Directory.GetFiles(_downloadDir, "*.part"));
    }

    [Fact]
    public async Task SseStream_On401Unauthorized_StopsImmediatelyAsUnauthenticated()
    {
        var attempts = 0;
        await using var server = new MockOrangeHubServer(async (_, ctx, _) =>
        {
            Interlocked.Increment(ref attempts);
            await ctx.WriteJsonAsync(401, "Unauthorized", "{\"error\":\"auth_required\"}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var streamClient = new DropEventStreamClient(http)
        {
            InitialReconnectDelay = TimeSpan.FromMilliseconds(30)
        };

        var states = new List<DropConnectionState>();
        streamClient.ConnectionStateChanged += s => states.Add(s);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await streamClient.RunAsync("dev-unauth-123456", cts.Token);

        Assert.Equal(1, attempts);
        Assert.Equal(DropConnectionState.Unauthenticated, states[^1]);
    }

    [Fact]
    public void SanitizeFilename_NeutralizesTraversalAndWindowsReservedNames()
    {
        Assert.Equal("evil.txt", AtomicFileDownloader.SanitizeFilename(@"..\..\evil.txt"));
        Assert.Equal("_CON.txt", AtomicFileDownloader.SanitizeFilename("CON.txt"));
        Assert.Equal("_nul", AtomicFileDownloader.SanitizeFilename("nul"));
        Assert.Equal("a_b_c_.png", AtomicFileDownloader.SanitizeFilename("a:b*c?.png"));

        var veryLong = new string('x', 220) + ".pdf";
        var safeLong = AtomicFileDownloader.SanitizeFilename(veryLong);
        Assert.True(safeLong.Length <= 160);
        Assert.EndsWith(".pdf", safeLong);
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch { }
    }
}
