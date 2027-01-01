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
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"), allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("测试用户");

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

        // P2-03: Multi-extension reserved names (before FIRST dot) + full path <= 240
        Assert.Equal("_CON.tar.gz", AtomicFileDownloader.SanitizeFilename("CON.tar.gz"));
        Assert.Equal("_nul.backup.zip", AtomicFileDownloader.SanitizeFilename("nul.backup.zip"));
        Assert.Equal("_LPT1.a.b", AtomicFileDownloader.SanitizeFilename("LPT1.a.b"));

        var deepDir = Path.Combine(Path.GetPathRoot(_tempDir) ?? "C:\\", new string('d', 60), new string('e', 60), new string('f', 50));
        var safeForDir = AtomicFileDownloader.SanitizeFilenameForDirectory(new string('a', 180) + ".pdf", deepDir);
        var fullCombined = Path.Combine(deepDir, safeForDir);
        Assert.True(fullCombined.Length <= AtomicFileDownloader.MaxSafeFullPathLength,
            $"Expected full path <= 240, got {fullCombined.Length}");
        Assert.EndsWith(".pdf", safeForDir);

        // P2-03 tail: tight 225-char dir stays strictly <= 240; impossible 236-char dir throws PathTooLongException
        var tightDir = Path.Combine(Path.GetPathRoot(_tempDir) ?? "C:\\", new string('a', 70), new string('b', 70), new string('c', 78));
        var tightSafe = AtomicFileDownloader.SanitizeFilenameForDirectory("very-long-report-filename.pdf", tightDir);
        Assert.True(Path.Combine(tightDir, tightSafe).Length <= AtomicFileDownloader.MaxSafeFullPathLength);

        var impossibleDir = Path.Combine(Path.GetPathRoot(_tempDir) ?? "C:\\", new string('a', 75), new string('b', 75), new string('c', 82));
        Assert.Throws<PathTooLongException>(() =>
            AtomicFileDownloader.SanitizeFilenameForDirectory("report.pdf", impossibleDir));
    }

    [Fact]
    public async Task AtomicDownload_MetadataVsContentLengthConflict_AndStalledReadTimeout_ZeroLeftover()
    {
        var halfMb = new byte[512 * 1024];
        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path == "/api/drop/items/conflict-item/file")
            {
                // Server declares 512 KB Content-Length, while DropItem metadata declares 1 MB!
                await ctx.WriteBytesAsync(200, "OK", halfMb, "application/octet-stream");
                return;
            }
            if (req.Path == "/api/drop/items/stalled-item/file")
            {
                // Send headers + 10 bytes of a 1000-byte body, then hang indefinitely
                await ctx.WriteBytesAsync(200, "OK", Encoding.UTF8.GetBytes("0123456789"),
                    "application/octet-stream", overrideContentLength: 1000);
                // Keep socket open until client times out
                await Task.Delay(TimeSpan.FromSeconds(10), ct);
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var client = new DropClient(http)
        {
            DownloadIdleReadTimeout = TimeSpan.FromMilliseconds(180)
        };

        // P1-06: 1 MB metadata vs 512 KB Content-Length conflict -> fail with ZERO leftover files
        var conflictDir = Path.Combine(_tempDir, "conflict-dir");
        var conflictItem = new DropItem("conflict-item", "file", null, "archive.zip", "application/zip", 1024 * 1024,
            null, null, null, null, null, null, null, null, false, true, true, 0, 0);
        await Assert.ThrowsAsync<IOException>(() => client.DownloadItemFileAsync(conflictItem, conflictDir));
        Assert.Empty(Directory.GetFiles(conflictDir));

        // P2-02: Stalled body stream hits idle timeout quickly and leaves ZERO .part files
        var stallDir = Path.Combine(_tempDir, "stall-dir");
        var stallItem = new DropItem("stalled-item", "file", null, "slow.bin", "application/octet-stream", 1000,
            null, null, null, null, null, null, null, null, false, true, true, 0, 0);
        await Assert.ThrowsAnyAsync<Exception>(() => client.DownloadItemFileAsync(stallItem, stallDir));
        Assert.Empty(Directory.GetFiles(stallDir));
    }

    [Fact]
    public async Task SseStream_RapidFlapDoesNotResetBackoff()
    {
        var timestamps = new List<long>();
        var sw = Stopwatch.StartNew();
        var count = 0;

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path != "/api/drop/events")
            {
                await ctx.WriteJsonAsync(404, "Not Found", "{}");
                return;
            }
            var n = Interlocked.Increment(ref count);
            lock (timestamps) timestamps.Add(sw.ElapsedMilliseconds);

            await ctx.BeginSseAsync();
            if (n <= 3)
            {
                // Immediately close after 200 OK (rapid flap < StableConnectionThreshold)
                await ctx.WriteSseRawAsync("event: ready\ndata: {}\n\n", ct);
                return;
            }

            await ctx.WriteSseRawAsync("event: device_removed\ndata: {\"deviceId\":\"dev-flap-123456\"}\n\n", ct);
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var streamClient = new DropEventStreamClient(http)
        {
            InitialReconnectDelay = TimeSpan.FromMilliseconds(70),
            MaxReconnectDelay = TimeSpan.FromMilliseconds(500),
            StableConnectionThreshold = TimeSpan.FromSeconds(5)
        };

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await streamClient.RunAsync("dev-flap-123456", cts.Token);

        Assert.Equal(4, count);
        var gap1 = timestamps[1] - timestamps[0];
        var gap2 = timestamps[2] - timestamps[1];
        var gap3 = timestamps[3] - timestamps[2];
        // The delays double deterministically (70, 140, 280 ms). Lower bounds, not gap comparisons: a cold first
        // reconnect (JIT) can make gap1 longer than gap2 without the backoff being reset.
        Assert.True(gap1 >= 60, $"Expected the first backoff >= 60ms, got {gap1}ms");
        Assert.True(gap2 >= 130, $"Expected rapid flap backoff to escalate: gap1={gap1}ms, gap2={gap2}ms");
        Assert.True(gap3 >= 260, $"Expected rapid flap backoff to escalate: gap2={gap2}ms, gap3={gap3}ms");
    }

    [Fact]
    public async Task Coordinator_RegistrationRetry_401Invalidation_StopCancellation_AndNonFatalPreferenceSave()
    {
        var regAttempts = 0;
        var sseStarted = 0;
        var downloadStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}",
                    new[] { ("Set-Cookie", "oh_session=retry-session; Path=/; HttpOnly") });
                return;
            }
            if (req.Path == "/api/drop/devices/register")
            {
                var n = Interlocked.Increment(ref regAttempts);
                if (n <= 2)
                {
                    await ctx.WriteJsonAsync(503, "Service Unavailable", "{\"error\":\"busy\"}");
                    return;
                }
                await ctx.WriteJsonAsync(200, "OK", "{\"device\":{\"id\":\"dev-rec-00001111\",\"name\":\"PC\",\"platform\":\"windows\",\"online\":true}}");
                return;
            }
            if (req.Path == "/api/drop/items" && req.Method == "POST")
            {
                await ctx.WriteJsonAsync(201, "Created", "{\"item\":{\"id\":\"delivered-ok-1\",\"kind\":\"text\",\"text\":\"hi\",\"fromDeviceId\":\"dev-rec-00001111\"}}");
                return;
            }
            if (req.Path == "/api/drop/items/slow-file-1/file")
            {
                downloadStarted.TrySetResult();
                await ctx.WriteBytesAsync(200, "OK", Encoding.UTF8.GetBytes("PARTIAL"),
                    "application/octet-stream", overrideContentLength: 5000);
                await Task.Delay(TimeSpan.FromSeconds(10), ct);
                return;
            }
            if (req.Path == "/api/drop/events")
            {
                Interlocked.Increment(ref sseStarted);
                await ctx.BeginSseAsync();
                await ctx.WriteSseRawAsync("event: ready\ndata: {\"ok\":true}\n\n", ct);
                await ctx.WriteSseRawAsync("event: drop\ndata: {\"id\":\"slow-file-1\",\"kind\":\"file\",\"filename\":\"big.bin\",\"size\":5000,\"fromDeviceId\":\"dev-other\",\"toDeviceId\":\"dev-rec-00001111\",\"incoming\":true,\"toThisDevice\":true}\n\n", ct);
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var baseConfigStore = new JsonConfigStore(_tempDir);
        var cfg = baseConfigStore.Load();
        cfg.ServerUrl = server.BaseUrl;
        cfg.DeviceId = "dev-rec-00001111";
        cfg.DeviceName = "PC";
        cfg.DownloadDirectory = _downloadDir;
        baseConfigStore.Save(cfg);

        var failingSaveStore = new FailingSaveConfigStore(baseConfigStore);
        var sessionStore = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(sessionStore, server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"), allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("测试用户");

        using var coordinator = new DropCoordinator(failingSaveStore, http)
        {
            InitialRegisterRetryDelay = TimeSpan.FromMilliseconds(40),
            MaxRegisterRetryDelay = TimeSpan.FromMilliseconds(120)
        };

        var warnings = new List<string>();
        coordinator.NonFatalWarning += w => { lock (warnings) warnings.Add(w); };

        // P1-05: Register retries past two 503s and reaches SSE + starts slow download
        await coordinator.StartAsync();
        await downloadStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(3, regAttempts);
        Assert.True(sseStarted >= 1);

        // P1-08: SendText succeeds even though IConfigStore.Save throws IOException!
        var target = new DropTarget(DropTargetKind.Device, "dev-phone", "user-me", "iPhone", IsOwnDevice: true);
        var sentItem = await coordinator.SendTextAsync(target, "hi");
        Assert.Equal("delivered-ok-1", sentItem.Id);
        Assert.Contains(warnings, w => w.Contains("已成功发送"));

        // P1-07: StopAndWait cancels in-flight slow download cleanly and leaves ZERO .part files
        await coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));
        Assert.Empty(Directory.GetFiles(_downloadDir));
    }

    [Fact]
    public async Task Coordinator_401OnRegister_InvalidatesSessionConsistently()
    {
        var regCalls = 0;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}",
                    new[] { ("Set-Cookie", "oh_session=expired-cookie; Path=/; HttpOnly") });
                return;
            }
            if (req.Path == "/api/drop/devices/register")
            {
                Interlocked.Increment(ref regCalls);
                await ctx.WriteJsonAsync(401, "Unauthorized", "{\"error\":\"auth_required\"}");
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var cfgStore = new JsonConfigStore(_tempDir);
        var cfg = cfgStore.Load();
        cfg.ServerUrl = server.BaseUrl;
        cfg.DeviceId = "dev-401-00001111";
        cfgStore.Save(cfg);

        var sessionStore = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(sessionStore, server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"), allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("测试用户");
        Assert.True(http.HasSessionCookies);

        using var coordinator = new DropCoordinator(cfgStore, http);
        var expiredTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        coordinator.AuthenticationExpired += _ => expiredTcs.TrySetResult();

        await coordinator.StartAsync();
        await expiredTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));

        Assert.Equal(1, regCalls);
        Assert.False(http.HasSessionCookies);
        Assert.False(File.Exists(sessionStore.FilePath));
        Assert.Equal(DropConnectionState.Unauthenticated, coordinator.State);
    }

    [Fact]
    public async Task Coordinator_StopDuringInflightRegister_NeverStartsSse()
    {
        var regStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseReg = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sseCalls = 0;

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}",
                    new[] { ("Set-Cookie", "oh_session=stop-race; Path=/; HttpOnly") });
                return;
            }
            if (req.Path == "/api/drop/devices/register")
            {
                regStarted.TrySetResult();
                await releaseReg.Task.WaitAsync(ct);
                await ctx.WriteJsonAsync(200, "OK", "{\"device\":{\"id\":\"dev-stop-race-001\",\"name\":\"PC\",\"platform\":\"windows\",\"online\":true}}");
                return;
            }
            if (req.Path == "/api/drop/events")
            {
                Interlocked.Increment(ref sseCalls);
                await ctx.BeginSseAsync();
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var cfgStore = new JsonConfigStore(_tempDir);
        var cfg = cfgStore.Load();
        cfg.ServerUrl = server.BaseUrl;
        cfg.DeviceId = "dev-stop-race-001";
        cfgStore.Save(cfg);

        var sessionStore = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(sessionStore, server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"), allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("测试用户");

        using var coordinator = new DropCoordinator(cfgStore, http);
        await coordinator.StartAsync();
        await regStarted.Task.WaitAsync(TimeSpan.FromSeconds(3));

        // Stop while register is still in-flight, then release the server response
        await coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(2));
        releaseReg.TrySetResult();
        await Task.Delay(150);

        Assert.Equal(0, sseCalls);
    }

    [Fact]
    public async Task Coordinator_StopCancelsInflightSend_AndRotatedCookieSaveFailureDoesNotFailDeliveredPost()
    {
        var slowSendStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var mode = "rotated_cookie_post";

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path == "/api/drop/devices/register")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"device\":{\"id\":\"dev-p107-0001\",\"name\":\"PC\",\"platform\":\"windows\",\"online\":true}}");
                return;
            }
            if (req.Path == "/api/drop/events")
            {
                await ctx.BeginSseAsync();
                await ctx.WriteSseRawAsync("event: ready\ndata: {}\n\n", ct);
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                return;
            }
            if (req.Path == "/api/drop/items" && req.Method == "POST")
            {
                if (mode == "rotated_cookie_post")
                {
                    await ctx.WriteJsonAsync(201, "Created",
                        "{\"item\":{\"id\":\"post-rotated-1\",\"kind\":\"text\",\"text\":\"ok\"}}",
                        new[] { ("Set-Cookie", "oh_session=rotated-cookie-v2; Path=/; HttpOnly") });
                    return;
                }

                slowSendStarted.TrySetResult();
                await Task.Delay(TimeSpan.FromSeconds(10), ct);
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var cfgStore = new JsonConfigStore(_tempDir);
        var cfg = cfgStore.Load();
        cfg.ServerUrl = server.BaseUrl;
        cfg.DeviceId = "dev-p107-0001";
        cfgStore.Save(cfg);

        // Session store that loads an existing session cleanly, but THROWS on Save (simulating disk full on cookie rotation)
        var failingSessionStore = new FailingSaveSessionStore(new StoredSession(
            ServerUrl: server.BaseUrl,
            Cookies: new[] { new StoredCookie("oh_session", "initial-cookie-v1", "127.0.0.1", "/", null, false, true) },
            UserDisplayName: "测试用户",
            SavedAtUtc: DateTimeOffset.UtcNow));

        using var http = new OrangeHubHttpClient(failingSessionStore, server.BaseUrl);
        using var coordinator = new DropCoordinator(cfgStore, http);
        var warnings = new List<string>();
        coordinator.NonFatalWarning += w => { lock (warnings) warnings.Add(w); };

        await coordinator.StartAsync();

        // P1-08 tail: 201 Created with rotated Set-Cookie MUST succeed even if DPAPI Save throws!
        var target = new DropTarget(DropTargetKind.Device, "dev-phone", "user-me", "iPhone", IsOwnDevice: true);
        var item = await coordinator.SendTextAsync(target, "ok");
        Assert.Equal("post-rotated-1", item.Id);
        Assert.Contains(warnings, w => w.Contains("续期保存失败"));

        // P1-07 tail: Stop() immediately cancels an in-flight SendTextAsync
        mode = "slow_send";
        var inflightSend = coordinator.SendTextAsync(target, "slow-payload");
        await slowSendStarted.Task.WaitAsync(TimeSpan.FromSeconds(3));
        coordinator.Stop();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => inflightSend.WaitAsync(TimeSpan.FromSeconds(3)));

        // P1-07 final close: Once stopped, new sends are rejected immediately (zero post-Stop send window)
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => coordinator.SendTextAsync(target, "after-stop"));
    }

    [Fact]
    public async Task MultiFileSendBatch_CoordinatorStopMidBatch_AbortsImmediatelyWithoutSendingNextFile()
    {
        var serverReceivedCount = 0;

        await using var server = new MockOrangeHubServer(async (req, ctx, ct) =>
        {
            if (req.Path == "/api/drop/devices/register")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"device\":{\"id\":\"dev-batch-stop-01\",\"name\":\"PC\",\"platform\":\"windows\",\"online\":true}}");
                return;
            }
            if (req.Path == "/api/drop/events")
            {
                await ctx.BeginSseAsync();
                await ctx.WriteSseRawAsync("event: ready\ndata: {}\n\n", ct);
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                return;
            }
            if (req.Path == "/api/drop/items" && req.Method == "POST")
            {
                var n = Interlocked.Increment(ref serverReceivedCount);
                await ctx.WriteJsonAsync(201, "Created", $"{{\"item\":{{\"id\":\"batch-item-{n}\",\"kind\":\"file\",\"filename\":\"f{n}.txt\",\"size\":5}}}}");
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var cfgStore = new JsonConfigStore(_tempDir);
        var cfg = cfgStore.Load();
        cfg.ServerUrl = server.BaseUrl;
        cfg.DeviceId = "dev-batch-stop-01";
        cfgStore.Save(cfg);

        var sessionStore = new DpapiSessionStore(_tempDir);
        sessionStore.Save(new StoredSession(
            server.BaseUrl,
            new[] { new StoredCookie("oh_session", "batch-cookie", "127.0.0.1", "/", null, false, true) },
            "测试用户",
            DateTimeOffset.UtcNow));

        using var http = new OrangeHubHttpClient(sessionStore, server.BaseUrl);
        using var coordinator = new DropCoordinator(cfgStore, http);
        await coordinator.StartAsync();

        var f1 = Path.Combine(_tempDir, "f1.txt");
        var f2 = Path.Combine(_tempDir, "f2.txt");
        var f3 = Path.Combine(_tempDir, "f3.txt");
        File.WriteAllText(f1, "hello");
        File.WriteAllText(f2, "hello");
        File.WriteAllText(f3, "hello");

        var target = new DropTarget(DropTargetKind.Device, "dev-phone", "user-me", "iPhone", IsOwnDevice: true);

        // Caller passes CancellationToken.None; Stop() after f1 must still abort f2 & f3 cleanly!
        var batchResult = await MultiFileSendBatch.SendFilesAsync(
            new[] { f1, f2, f3 },
            async (path, token) =>
            {
                await coordinator.SendFileAsync(target, path, token);
                if (path == f1)
                {
                    coordinator.Stop();
                }
            },
            ct: CancellationToken.None);

        Assert.True(batchResult.Cancelled);
        Assert.Single(batchResult.SucceededFiles);
        Assert.Equal(f1, batchResult.SucceededFiles[0]);
        Assert.Empty(batchResult.FailedFiles);
        Assert.Equal(new[] { f2, f3 }, batchResult.RemainingUnsentFiles);
        Assert.Equal(1, serverReceivedCount);
    }

    private sealed class FailingSaveSessionStore : ISessionStore
    {
        private readonly StoredSession _initial;
        public FailingSaveSessionStore(StoredSession initial) => _initial = initial;
        public StoredSession? Load() => _initial;
        public SessionLoadResult LoadDetailed() => new(SessionLoadStatus.Loaded, _initial);
        public void Save(StoredSession session) => throw new IOException("模拟磁盘只读导致 Cookie 续期保存失败");
        public void Clear() { }
    }

    private sealed class FailingSaveConfigStore : IConfigStore
    {
        private readonly IConfigStore _inner;
        public FailingSaveConfigStore(IConfigStore inner) => _inner = inner;
        public AppConfig Load() => _inner.Load();
        public ConfigLoadResult LoadDetailed() => _inner.LoadDetailed();
        public void Save(AppConfig config) => throw new IOException("模拟磁盘只读");
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch { }
    }
}
