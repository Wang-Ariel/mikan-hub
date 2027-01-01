using System.Diagnostics;
using OrangeHub.Core.Auth;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>The tray session's epoch/revision, its published snapshot and the commits the main window relies on.</summary>
public sealed class SessionStateVersionTests
{
    private const string Server = "https://hub.mikanhub.local";

    private static StoredCookie Cookie(string name, string value, string domain = "hub.mikanhub.local", string path = "/") =>
        new(name, value, domain, path, DateTimeOffset.UtcNow.AddDays(30), false, true);

    private sealed class MemoryStore : ISessionStore
    {
        public StoredSession? Saved { get; set; }
        public Exception? SaveError { get; set; }
        public Exception? ClearError { get; set; }
        public ManualResetEventSlim? SaveGate { get; set; }
        public ManualResetEventSlim SaveEntered { get; } = new();

        public StoredSession? Load() => Saved;

        public SessionLoadResult LoadDetailed() =>
            Saved is null ? new(SessionLoadStatus.NotFound, null) : new(SessionLoadStatus.Loaded, Saved);

        public void Save(StoredSession session)
        {
            SaveEntered.Set();
            SaveGate?.Wait();
            if (SaveError is { } e) throw e;
            Saved = session;
        }

        public void Clear()
        {
            if (ClearError is { } e) throw e;
            Saved = null;
        }
    }

    private static (OrangeHubHttpClient Http, MemoryStore Store) SignedIn(string server = Server, params StoredCookie[] cookies)
    {
        var host = new Uri(server).Host;
        var store = new MemoryStore
        {
            Saved = new StoredSession(server, cookies.Length == 0 ? new[] { Cookie("access_token", "A", host) } : cookies, "owner", DateTimeOffset.UtcNow),
        };
        return (new OrangeHubHttpClient(store, server), store);
    }

    private static string? Value(OrangeHubHttpClient http, string name = "access_token") =>
        http.GetSessionState().Cookies.FirstOrDefault(c => c.Name == name)?.Value;

    [Fact]
    public void EverySessionCommit_BumpsTheEpoch_AndThePublishedStateCarriesTheServer()
    {
        var (http, _) = SignedIn();
        var s0 = http.GetSessionState();
        Assert.Equal(new Uri(Server + "/"), s0.Origin);

        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");
        var e1 = http.GetSessionState().Epoch;
        Assert.True(e1 > s0.Epoch);

        http.InvalidateSessionOnUnauthorized();
        var e2 = http.GetSessionState().Epoch;
        Assert.True(e2 > e1);

        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "C") }, "owner");
        var ticket = http.BeginSignOut();
        Assert.True(ticket.Epoch > e2 + 1);
        Assert.True(http.EndSignOut(ticket));
        Assert.True(http.GetSessionState().Epoch > ticket.Epoch);

        var before = http.GetSessionState().Epoch;
        http.SetServerUrl("https://other.mikanhub.local", clearCookiesIfChanged: false);
        var after = http.GetSessionState();
        Assert.True(after.Epoch > before);
        Assert.Equal(new Uri("https://other.mikanhub.local/"), after.Origin);
    }

    [Fact]
    public void SameServerUrl_KeepsTheVersion()
    {
        var (http, _) = SignedIn();
        var before = http.GetSessionState();
        http.SetServerUrl(Server + "/", clearCookiesIfChanged: true);
        Assert.True(http.GetSessionState().IsSameVersion(before));
        Assert.Equal("A", Value(http));
    }

    // ---- R3-02: a sign-out makes the session unusable locally before the remote revoke ----

    [Fact]
    public void BeginSignOut_EndsTheSessionLocallyAtOnce_AndIsIdempotent()
    {
        var (http, store) = SignedIn();
        var before = http.GetSessionState();
        var ticket = http.BeginSignOut();

        Assert.True(ticket.HadSession);
        Assert.True(http.IsSigningOut);
        Assert.False(http.HasSessionCookies);
        Assert.Empty(http.GetSessionState().Cookies);
        Assert.True(http.GetSessionState().Epoch > before.Epoch);
        Assert.Same(ticket, http.BeginSignOut());
        Assert.NotNull(store.Saved);            // the file goes only when the sign-out ends

        Assert.True(http.EndSignOut(ticket));
        Assert.False(http.IsSigningOut);
        Assert.Null(store.Saved);
    }

    [Fact]
    public void EndSignOut_AfterANewSignIn_LeavesTheNewSessionAlone()
    {
        var (http, store) = SignedIn();
        var ticket = http.BeginSignOut();
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");

        Assert.False(http.EndSignOut(ticket));
        Assert.True(http.HasSessionCookies);
        Assert.Equal("B", Value(http));
        Assert.Equal("B", Assert.Single(store.Saved!.Cookies).Value);
    }

    [Fact]
    public async Task Logout_RevokesWithTheOldCookie_WhileTheSessionIsAlreadyUnusableLocally()
    {
        OrangeHubHttpClient? client = null;
        bool? localDuringRevoke = null;
        string? cookieSent = null;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            localDuringRevoke = client!.HasSessionCookies;
            cookieSent = req.GetHeader("Cookie");
            await ctx.WriteJsonAsync(200, "OK", "{\"ok\":true}");
        });
        var (http, store) = SignedIn(server.BaseUrl);
        client = http;

        await new DesktopAuthClient(http).LogoutAsync();

        Assert.False(localDuringRevoke);
        Assert.Contains("access_token=A", cookieSent);
        Assert.False(http.HasSessionCookies);
        Assert.Null(store.Saved);
    }

    // ---- conditional clear: who is signed in, not which cookie value ----

    [Fact]
    public void ConditionalClear_OfAnOlderSignIn_ChangesNothing()
    {
        var (http, store) = SignedIn();
        var old = http.GetSessionState();
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");

        Assert.Null(http.TryClearSession(old.Epoch));
        Assert.True(http.HasSessionCookies);
        Assert.NotNull(store.Saved);
    }

    [Fact]
    public void ConditionalClear_WhenDeletingFails_KeepsTheSession_AndARetryReallyClears()
    {
        var (http, store) = SignedIn();
        var read = http.GetSessionState();
        store.ClearError = new UnauthorizedAccessException("locked");

        Assert.Throws<UnauthorizedAccessException>(() => http.TryClearSession(read.Epoch));
        Assert.True(http.HasSessionCookies);
        Assert.True(http.GetSessionState().IsSameVersion(read));
        Assert.NotNull(store.Saved);

        store.ClearError = null;
        var after = http.TryClearSession(read.Epoch);
        Assert.Equal(http.GetSessionState().Epoch, after);
        Assert.False(http.HasSessionCookies);
        Assert.Null(store.Saved);
    }

    // ---- R3-06: a native Set-Cookie changes the container and the revision in one critical section ----

    [Fact]
    public async Task NativeRotation_UpdatesCookiesAndRevisionTogether_AndKeepsTheSignIn()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
            await ctx.WriteJsonAsync(200, "OK", "{}", new[] { ("Set-Cookie", "access_token=B; Path=/; HttpOnly") }));
        var (http, store) = SignedIn(server.BaseUrl);
        var before = http.GetSessionState();

        using (await http.SendAsync(http.CreateRequest(HttpMethod.Get, "/api/me"), allowAutoPersistCookies: false)) { }

        var after = http.GetSessionState();
        Assert.Equal("B", Value(http));
        Assert.Equal(before.Epoch, after.Epoch);
        Assert.True(after.Revision > before.Revision);
        Assert.Contains("access_token=A", server.ReceivedRequests.Single().GetHeader("Cookie"));
        // A sign-out of the same sign-in still clears it after the rotation.
        Assert.NotNull(http.TryClearSession(before.Epoch));
        Assert.Null(store.Saved);
    }

    [Fact]
    public async Task UnchangedSetCookie_KeepsTheRevision()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
            await ctx.WriteJsonAsync(200, "OK", "{}", new[] { ("Set-Cookie", "family_ui=1; Path=/") }));
        var (http, _) = SignedIn(server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Get, "/a"))) { }
        var first = http.GetSessionState();
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Get, "/a"))) { }
        Assert.True(http.GetSessionState().IsSameVersion(first));
    }

    [Fact]
    public async Task SetCookieOfAResponseSentForAnEndedSession_IsNotApplied()
    {
        var release = new TaskCompletionSource();
        var arrived = new TaskCompletionSource();
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            arrived.TrySetResult();
            await release.Task;
            await ctx.WriteJsonAsync(200, "OK", "{}", new[] { ("Set-Cookie", "access_token=OLD-ROTATED; Path=/; HttpOnly") });
        });
        var (http, _) = SignedIn(server.BaseUrl);
        var pending = http.SendAsync(http.CreateRequest(HttpMethod.Get, "/api/me"));
        await arrived.Task;

        var host = new Uri(server.BaseUrl).Host;
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "NEW", host) }, "other");
        var committed = http.GetSessionState();
        release.SetResult();
        using (await pending) { }

        Assert.Equal("NEW", Value(http));
        Assert.True(http.GetSessionState().IsSameVersion(committed));
    }

    // ---- R3-08: reading the session never waits for a DPAPI write ----

    [Fact]
    public async Task ReadingTheSession_DoesNotWaitForASlowDpapiWrite()
    {
        var (http, store) = SignedIn();
        store.SaveGate = new ManualResetEventSlim(false);
        store.SaveEntered.Reset();
        var writer = Task.Run(() => http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner"));
        Assert.True(store.SaveEntered.Wait(TimeSpan.FromSeconds(5)));   // the writer holds the session lock now

        var watch = Stopwatch.StartNew();
        var state = http.GetSessionState();
        var signedIn = http.HasSessionCookies;
        watch.Stop();

        Assert.True(watch.Elapsed < TimeSpan.FromMilliseconds(500), $"read took {watch.Elapsed}");
        Assert.Equal("A", state.Cookies.Single().Value);                // the last committed state
        Assert.True(signedIn);
        store.SaveGate.Set();
        await writer;
        Assert.Equal("B", Value(http));
    }
}
