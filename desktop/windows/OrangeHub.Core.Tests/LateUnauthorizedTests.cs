using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>An in-memory DPAPI stand-in for tests that need to inspect or fail the persisted session.</summary>
internal sealed class TestSessionStore : ISessionStore
{
    public StoredSession? Saved { get; set; }
    public Exception? ClearError { get; set; }
    public int Clears { get; private set; }

    public StoredSession? Load() => Saved;

    public SessionLoadResult LoadDetailed() =>
        Saved is null ? new(SessionLoadStatus.NotFound, null) : new(SessionLoadStatus.Loaded, Saved);

    public void Save(StoredSession session) => Saved = session;

    public void Clear()
    {
        if (ClearError is { } e) throw e;
        Clears++;
        Saved = null;
    }
}

/// <summary>
/// Review R4-02: a 401 ends only the session its request was sent with. Each test pauses a request of session A
/// at the server, commits a new sign-in B, then lets the server answer 401: B must survive, on every path
/// (device list, send, register, download, SSE). A 401 of the current session still signs out.
/// </summary>
public sealed class LateUnauthorizedTests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Late401-" + Path.GetRandomFileName());

    public LateUnauthorizedTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    /// <summary>A mock server that answers the first request on <see cref="PausePath"/> with 401 once released.</summary>
    private sealed class Server : IAsyncDisposable
    {
        public string PausePath { get; init; } = string.Empty;
        public string PauseMethod { get; init; } = "GET";
        public bool OfferIncomingFile { get; init; }

        /// <summary>When set, the paused request is answered 200 with this Set-Cookie instead of 401.</summary>
        public string? PauseSetCookie { get; init; }
        public TaskCompletionSource Arrived { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public List<string?> SseCookies { get; } = new();
        public List<string?> RegisterCookies { get; } = new();
        public MockOrangeHubServer Mock { get; private set; } = null!;
        private int _paused;

        public static async Task<Server> StartAsync(Server s)
        {
            s.Mock = new MockOrangeHubServer(s.HandleAsync);
            await Task.CompletedTask;
            return s;
        }

        private async Task HandleAsync(MockHttpRequest req, MockRawResponseContext ctx, CancellationToken ct)
        {
            if (req.Path == PausePath && req.Method == PauseMethod && Interlocked.Exchange(ref _paused, 1) == 0)
            {
                Arrived.TrySetResult();
                await Release.Task.WaitAsync(ct);
                if (PauseSetCookie is { } setCookie)
                {
                    await ctx.WriteJsonAsync(200, "OK", "{\"devices\":[]}", new[] { ("Set-Cookie", setCookie) });
                    return;
                }

                await ctx.WriteJsonAsync(401, "Unauthorized", "{\"error\":\"auth_required\"}");
                return;
            }

            switch (req.Path)
            {
                case "/api/drop/devices/register":
                    lock (RegisterCookies) RegisterCookies.Add(req.GetHeader("Cookie"));
                    await ctx.WriteJsonAsync(200, "OK", "{\"device\":{\"id\":\"dev-late-00001111\",\"name\":\"PC\",\"platform\":\"windows\",\"online\":true,\"isThis\":true}}");
                    return;
                case "/api/drop/items" when req.Method == "POST":
                    await ctx.WriteJsonAsync(201, "Created", "{\"item\":{\"id\":\"sent-1\",\"kind\":\"text\",\"text\":\"x\",\"fromDeviceId\":\"dev-late-00001111\",\"toDeviceId\":\"dev-phone\"}}");
                    return;
                case "/api/drop/events":
                    lock (SseCookies) SseCookies.Add(req.GetHeader("Cookie"));
                    await ctx.BeginSseAsync();
                    await ctx.WriteSseRawAsync("event: ready\ndata: {\"ok\":true}\n\n", ct);
                    if (OfferIncomingFile)
                    {
                        await ctx.WriteSseRawAsync("event: drop\ndata: {\"id\":\"in-1\",\"kind\":\"file\",\"filename\":\"a.txt\",\"mimeType\":\"text/plain\",\"size\":3,\"fromDeviceId\":\"dev-phone\",\"toDeviceId\":\"dev-late-00001111\",\"incoming\":true,\"toThisDevice\":true}\n\n", ct);
                    }

                    await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                    return;
                default:
                    await ctx.WriteJsonAsync(404, "Not Found", "{}");
                    return;
            }
        }

        public ValueTask DisposeAsync() => Mock.DisposeAsync();
    }

    private (OrangeHubHttpClient Http, TestSessionStore Store, JsonConfigStore Config) SignedInAsA(Server server)
    {
        var config = new JsonConfigStore(_tempDir);
        var cfg = config.Load();
        cfg.ServerUrl = server.Mock.BaseUrl;
        cfg.DeviceId = "dev-late-00001111";
        cfg.DeviceName = "PC";
        cfg.DownloadDirectory = Path.Combine(_tempDir, "downloads");
        config.Save(cfg);
        var store = new TestSessionStore();
        var http = new OrangeHubHttpClient(store, server.Mock.BaseUrl);
        http.ReplaceAndPersistSessionCookies(new[] { Token(server, "A") }, "A");
        return (http, store, config);
    }

    private static StoredCookie Token(Server server, string value) =>
        new("access_token", value, new Uri(server.Mock.BaseUrl).Host, "/", DateTimeOffset.UtcNow.AddDays(30), false, true);

    private static void AssertStillSignedInAsB(OrangeHubHttpClient http, TestSessionStore store, long epochB, int expiredEvents)
    {
        Assert.Equal(0, expiredEvents);
        Assert.True(http.HasSessionCookies);
        Assert.Equal(epochB, http.GetSessionState().Epoch);
        Assert.Equal("B", Assert.Single(http.GetSessionState().Cookies).Value);
        Assert.Equal("B", Assert.Single(store.Saved!.Cookies).Value);
    }

    /// <summary>The same sign-in's cookies renewed in the main window and written back (same epoch, new revision).</summary>
    private static long RenewTo(OrangeHubHttpClient http, Server server, string value)
    {
        var before = http.GetSessionState();
        var renewed = http.TryRenewSession(before, new[] { Token(server, value) });
        Assert.NotNull(renewed);
        Assert.Equal(before.Epoch, renewed!.Epoch);
        Assert.True(renewed.Revision > before.Revision);
        return renewed.Epoch;
    }

    private static void AssertStillSignedInWith(OrangeHubHttpClient http, TestSessionStore store, string value, long epoch, int expiredEvents)
    {
        Assert.Equal(0, expiredEvents);
        Assert.True(http.HasSessionCookies);
        Assert.Equal(epoch, http.GetSessionState().Epoch);
        Assert.Equal(value, Assert.Single(http.GetSessionState().Cookies).Value);
        Assert.Equal(value, Assert.Single(store.Saved!.Cookies).Value);
    }

    // ---- R5-03: a late 401 of the cookies a renewal replaced (same sign-in, same epoch) keeps the renewal ----

    [Fact]
    public async Task LateDeviceList401_AfterARenewalOfTheSameSignIn_KeepsTheRenewedCookies()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/devices" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;

        var list = coordinator.FetchDevicesAsync();
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));   // sent with A
        var epoch = RenewTo(http, server, "A2");
        server.Release.SetResult();                                       // A's 401 arrives after the renewal

        var ex = await Assert.ThrowsAsync<ApiException>(() => list);
        Assert.Equal(epoch, ex.SessionEpoch);
        Assert.True(ex.RequestSession!.Value.Revision < http.GetSessionState().Revision);
        AssertStillSignedInWith(http, store, "A2", epoch, expired);
    }

    [Fact]
    public async Task LateSse401_AfterARenewalOfTheSameSignIn_ReconnectsWithTheRenewedCookie()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/events" });
        var (http, store, _) = SignedInAsA(server);
        using var __ = http;
        var stream = new DropEventStreamClient(http) { InitialReconnectDelay = TimeSpan.FromMilliseconds(20) };
        var unauthorized = 0;
        stream.UnauthorizedEncountered += _ => unauthorized++;
        var connected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        stream.ConnectionStateChanged += s => { if (s == DropConnectionState.Connected) connected.TrySetResult(); };

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var run = stream.RunAsync("dev-late-00001111", cts.Token);
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var epoch = RenewTo(http, server, "A2");
        server.Release.SetResult();

        await connected.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        await run;

        Assert.Equal(0, unauthorized);
        Assert.Contains("access_token=A2", Assert.Single(server.SseCookies));
        AssertStillSignedInWith(http, store, "A2", epoch, 0);
    }

    [Fact]
    public async Task A401OfTheRenewedCookiesThemselves_StillSignsOut()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/devices" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;
        RenewTo(http, server, "A2");

        server.Release.SetResult();                                       // sent with A2, answered 401
        await Assert.ThrowsAsync<ApiException>(() => coordinator.FetchDevicesAsync());

        Assert.Equal(1, expired);
        Assert.False(http.HasSessionCookies);
        Assert.Null(store.Saved);
    }

    [Fact]
    public async Task LateResponseRemovingTheOldCookie_AfterARenewal_DoesNotEndTheSession()
    {
        await using var server = await Server.StartAsync(new Server
        {
            PausePath = "/api/drop/devices",
            PauseSetCookie = "access_token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly",
        });
        var (http, store, _) = SignedInAsA(server);
        using var __ = http;
        var ended = 0;
        http.SessionEndedByServer += _ => ended++;

        var send = Task.Run(async () =>
        {
            using var req = http.CreateRequest(HttpMethod.Get, "/api/drop/devices");
            using var resp = await http.SendAsync(req);
        });
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));   // sent with A
        var epoch = RenewTo(http, server, "A2");
        server.Release.SetResult();                                       // the server clears A's cookie
        await send;

        Assert.Equal(0, ended);
        AssertStillSignedInWith(http, store, "A2", epoch, 0);
    }

    [Fact]
    public async Task LateRegister401_AfterARenewalOfTheSameSignIn_RegistersAgain_AndConnects()
    {
        // Review R6-01: the registration loop goes on with the renewed cookies instead of ending.
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/devices/register", PauseMethod = "POST" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http) { InitialRegisterRetryDelay = TimeSpan.FromMilliseconds(50) };
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;

        await coordinator.StartAsync();
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));   // the first registration, sent with A
        var epoch = RenewTo(http, server, "A2");
        server.Release.SetResult();                                       // its 401 arrives after the renewal

        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (DateTime.UtcNow < deadline && server.SseCookies.Count == 0)
        {
            await Task.Delay(20);
        }

        await coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));
        Assert.Contains("access_token=A2", Assert.Single(server.RegisterCookies));   // registered again, with A2
        Assert.Contains("access_token=A2", Assert.Single(server.SseCookies));        // and connected
        AssertStillSignedInWith(http, store, "A2", epoch, expired);
    }

    [Fact]
    public async Task LateDeviceList401_AfterANewSignIn_KeepsTheNewSession()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/devices" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;

        var list = coordinator.FetchDevicesAsync();
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));
        http.ReplaceAndPersistSessionCookies(new[] { Token(server, "B") }, "B");
        var epochB = http.GetSessionState().Epoch;
        server.Release.SetResult();

        var ex = await Assert.ThrowsAsync<ApiException>(() => list);
        Assert.True(ex.SessionEpoch < epochB);
        AssertStillSignedInAsB(http, store, epochB, expired);
    }

    [Fact]
    public async Task CurrentSession401_StillSignsOut()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/devices" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;

        server.Release.SetResult();
        await Assert.ThrowsAsync<ApiException>(() => coordinator.FetchDevicesAsync());

        Assert.Equal(1, expired);
        Assert.False(http.HasSessionCookies);
        Assert.Null(store.Saved);
    }

    [Fact]
    public async Task LateSend401_AfterANewSignIn_KeepsTheNewSession()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/items", PauseMethod = "POST" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;
        await coordinator.StartAsync();

        var send = coordinator.SendTextAsync(new DropTarget(DropTargetKind.Device, "dev-phone", "user-me", "iPhone"), "hi");
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));
        http.ReplaceAndPersistSessionCookies(new[] { Token(server, "B") }, "B");
        var epochB = http.GetSessionState().Epoch;
        server.Release.SetResult();

        await Assert.ThrowsAsync<ApiException>(() => send);
        await coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));
        AssertStillSignedInAsB(http, store, epochB, expired);
    }

    [Fact]
    public async Task LateRegister401_AfterANewSignIn_KeepsTheNewSession()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/devices/register", PauseMethod = "POST" });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;

        await coordinator.StartAsync();
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));
        http.ReplaceAndPersistSessionCookies(new[] { Token(server, "B") }, "B");
        var epochB = http.GetSessionState().Epoch;
        server.Release.SetResult();
        await Task.Delay(300);
        await coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));

        AssertStillSignedInAsB(http, store, epochB, expired);
    }

    [Fact]
    public async Task LateDownload401_AfterANewSignIn_KeepsTheNewSession()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/items/in-1/file", OfferIncomingFile = true });
        var (http, store, config) = SignedInAsA(server);
        using var _ = http;
        using var coordinator = new DropCoordinator(config, http);
        var expired = 0;
        coordinator.AuthenticationExpired += _ => expired++;

        await coordinator.StartAsync();
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));

        http.ReplaceAndPersistSessionCookies(new[] { Token(server, "B") }, "B");
        var epochB = http.GetSessionState().Epoch;
        server.Release.SetResult();
        await Task.Delay(300);
        await coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3));

        AssertStillSignedInAsB(http, store, epochB, expired);
    }

    [Fact]
    public async Task LateSse401_AfterANewSignIn_Reconnects_WithTheNewSession()
    {
        await using var server = await Server.StartAsync(new Server { PausePath = "/api/drop/events" });
        var (http, store, _) = SignedInAsA(server);
        using var __ = http;
        var stream = new DropEventStreamClient(http) { InitialReconnectDelay = TimeSpan.FromMilliseconds(20) };
        var unauthorized = 0;
        stream.UnauthorizedEncountered += _ => unauthorized++;
        var connected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        stream.ConnectionStateChanged += s => { if (s == DropConnectionState.Connected) connected.TrySetResult(); };

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var run = stream.RunAsync("dev-late-00001111", cts.Token);
        await server.Arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));
        http.ReplaceAndPersistSessionCookies(new[] { Token(server, "B") }, "B");
        var epochB = http.GetSessionState().Epoch;
        server.Release.SetResult();

        await connected.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();
        await run;

        Assert.Equal(0, unauthorized);
        Assert.Contains("access_token=B", Assert.Single(server.SseCookies));
        AssertStillSignedInAsB(http, store, epochB, 0);
    }
}
