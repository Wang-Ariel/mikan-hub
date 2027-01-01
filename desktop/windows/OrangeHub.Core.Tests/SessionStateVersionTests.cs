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

        Assert.True(http.InvalidateSessionOnUnauthorized(http.GetSessionState().Version).Invalidated);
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
    public void BeginSignOut_EndsTheSessionLocallyAtOnce_AndDeletesTheFileBeforeAnyWait()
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
        Assert.Null(store.Saved);               // R4-04: gone before the remote revoke is even sent

        Assert.True(http.EndSignOut(ticket));
        Assert.False(http.IsSigningOut);
        Assert.Null(store.Saved);
    }

    [Fact]
    public void QuitDuringTheRemoteRevoke_AndRestart_DoesNotRestoreTheSession()
    {
        // R4-04: the app quits (or crashes) while the revoke waits; the next start reads the same store.
        var (http, store) = SignedIn();
        http.BeginSignOut();
        http.Dispose();

        using var restarted = new OrangeHubHttpClient(store, Server);
        Assert.False(restarted.HasSessionCookies);
        Assert.Empty(restarted.GetSessionState().Cookies);
    }

    [Fact]
    public void FailedDeleteAtSignOutStart_IsRetried_AndReportedByEndSignOut()
    {
        var (http, store) = SignedIn();
        store.ClearError = new UnauthorizedAccessException("locked");
        var ticket = http.BeginSignOut();
        Assert.False(http.HasSessionCookies);
        Assert.NotNull(store.Saved);

        Assert.Throws<UnauthorizedAccessException>(() => http.EndSignOut(ticket));
        Assert.False(http.HasSessionCookies);

        store.ClearError = null;
        var again = http.BeginSignOut();
        Assert.True(http.EndSignOut(again));
        Assert.Null(store.Saved);
    }

    // ---- R5-06: a delete that failed is owed until it succeeds, and exit reads it ----

    [Fact]
    public void FailedFirstDelete_QuitDuringTheRemoteRevoke_ExitRetriesIt_AndARestartStaysSignedOut()
    {
        var (http, store) = SignedIn();
        store.ClearError = new IOException("sharing violation");
        http.BeginSignOut();                       // the first delete fails; the remote revoke is now pending
        Assert.True(http.HasPendingStoreClear);
        Assert.NotNull(store.Saved);

        store.ClearError = null;                   // exit, while the revoke still waits: the owed delete is retried
        Assert.Null(http.RetryPendingStoreClear());
        Assert.False(http.HasPendingStoreClear);
        Assert.Null(store.Saved);

        using var restarted = new OrangeHubHttpClient(store, Server);
        Assert.False(restarted.HasSessionCookies);
    }

    [Fact]
    public void FailedFirstDelete_ThatStillFailsAtExit_IsReported_AndStaysOwed()
    {
        var (http, store) = SignedIn();
        store.ClearError = new IOException("sharing violation");
        http.BeginSignOut();

        var error = http.RetryPendingStoreClear();
        Assert.IsType<IOException>(error);
        Assert.True(http.HasPendingStoreClear);
        // This is why exit must ask: a restart now would restore the signed-out session.
        using var restarted = new OrangeHubHttpClient(store, Server);
        Assert.True(restarted.HasSessionCookies);
    }

    [Fact]
    public void FailedDeleteAtTheEndOfTheSignOut_IsStillOwed_AfterTheSignOutEnded()
    {
        var (http, store) = SignedIn();
        store.ClearError = new IOException("sharing violation");
        var ticket = http.BeginSignOut();
        Assert.Throws<IOException>(() => http.EndSignOut(ticket));
        Assert.False(http.IsSigningOut);
        Assert.True(http.HasPendingStoreClear);

        store.ClearError = null;
        Assert.Null(http.RetryPendingStoreClear());
        Assert.Null(store.Saved);
    }

    [Fact]
    public void ASessionSavedAfterAnOwedDelete_IsNeverDeletedByTheRetry()
    {
        var (http, store) = SignedIn();
        store.ClearError = new IOException("sharing violation");
        var ticket = http.BeginSignOut();
        Assert.Throws<IOException>(() => http.EndSignOut(ticket));
        store.ClearError = null;

        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "next");
        Assert.False(http.HasPendingStoreClear);
        Assert.Null(http.RetryPendingStoreClear());
        Assert.Equal("B", Assert.Single(store.Saved!.Cookies).Value);
    }

    [Fact]
    public void ExpiredSession_WhoseDeleteFails_IsOwedToo()
    {
        var (http, store) = SignedIn();
        store.ClearError = new IOException("sharing violation");
        var handling = http.InvalidateSessionOnUnauthorized(http.GetSessionState().Version);
        Assert.True(handling.Invalidated);
        Assert.NotNull(handling.CleanupWarning);
        Assert.True(http.HasPendingStoreClear);

        store.ClearError = null;
        Assert.Null(http.RetryPendingStoreClear());
        Assert.Null(store.Saved);
    }

    [Fact]
    public void NoSignInCanBeCommittedDuringASignOut_SoItsTicketNeverEndsANewerSession()
    {
        // R4-06: a sign-in that completes between the two halves of a sign-out is refused, not signed out.
        var (http, store) = SignedIn();
        var ticket = http.BeginSignOut();

        var ex = Assert.Throws<InvalidOperationException>(() =>
            http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner"));
        Assert.Contains("正在退出登录", ex.Message);
        Assert.Same(ticket, http.BeginSignOut());
        Assert.True(http.IsCurrentSignOut(ticket));
        Assert.True(http.EndSignOut(ticket));
        Assert.Null(store.Saved);

        // After the sign-out a sign-in works, and the old ticket no longer applies to it.
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");
        Assert.False(http.IsCurrentSignOut(ticket));
        Assert.False(http.EndSignOut(ticket));
        Assert.Equal("B", Value(http));
    }

    [Fact]
    public async Task LogoutWithAStaleTicket_SendsNoRevoke_AndLeavesTheNewSession()
    {
        var revokes = 0;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            Interlocked.Increment(ref revokes);
            await ctx.WriteJsonAsync(200, "OK", "{\"ok\":true}");
        });
        var (http, store) = SignedIn(server.BaseUrl);
        var host = new Uri(server.BaseUrl).Host;
        var ticket = http.BeginSignOut();
        Assert.True(http.EndSignOut(ticket));
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B", host) }, "owner");

        await new DesktopAuthClient(http).LogoutAsync(ticket);

        Assert.Equal(0, revokes);
        Assert.Equal("B", Value(http));
        Assert.NotNull(store.Saved);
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
        // The restored (host-only) cookie is replaced, not duplicated next to the server's one.
        Assert.Equal("B", Assert.Single(after.Cookies).Value);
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

    // ---- R4-05: the server removing the sign-in cookie ends the session, on disk too ----

    [Fact]
    public async Task ServerDeletingTheSignInCookie_EndsTheSession_AndARestartStaysSignedOut()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
            await ctx.WriteJsonAsync(200, "OK", "{}", new[]
            {
                ("Set-Cookie", "access_token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly"),
                ("Set-Cookie", "family_ui=1; Path=/"),
            }));
        var (http, store) = SignedIn(server.BaseUrl);
        var ended = new List<string?>();
        http.SessionEndedByServer += w => ended.Add(w);
        var before = http.GetSessionState();

        using (await http.SendAsync(http.CreateRequest(HttpMethod.Get, "/api/me"))) { }

        Assert.Single(ended);
        Assert.False(http.HasSessionCookies);       // the remaining auxiliary cookie does not count
        Assert.True(http.GetSessionState().Epoch > before.Epoch);
        Assert.Null(store.Saved);
        using var restarted = new OrangeHubHttpClient(store, server.BaseUrl);
        Assert.False(restarted.HasSessionCookies);
    }

    [Fact]
    public async Task AuxiliaryCookieChanges_AreNotSessionChanges()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
            await ctx.WriteJsonAsync(200, "OK", "{}", new[] { ("Set-Cookie", $"family_ui={req.Path.Length}; Path=/") }));
        var (http, _) = SignedIn(server.BaseUrl);
        var before = http.GetSessionState();
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Get, "/a"))) { }
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Get, "/abc"))) { }
        Assert.True(http.GetSessionState().IsSameVersion(before));
        Assert.True(http.HasSessionCookies);
    }

    // ---- R4-03 primitives: who a cookie signs in, and the conditional renewal write ----

    [Fact]
    public async Task IdentifyUser_AsksTheServerWithExactlyTheGivenCookies()
    {
        string? cookieSeen = null;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            cookieSeen = req.GetHeader("Cookie");
            var json = cookieSeen?.Contains("access_token=GOOD") == true
                ? "{\"authenticated\":true,\"user\":{\"id\":\"u-owner\"}}"
                : "{\"authenticated\":false}";
            await ctx.WriteJsonAsync(200, "OK", json);
        });
        var (http, _) = SignedIn(server.BaseUrl);
        var host = new Uri(server.BaseUrl).Host;

        Assert.Equal("u-owner", await http.IdentifyUserAsync(http.GetSessionState().Epoch, new Uri(server.BaseUrl), new[] { Cookie("access_token", "GOOD", host) }));
        Assert.Equal("access_token=GOOD", cookieSeen);      // not the tray's own cookie
        Assert.Null(await http.IdentifyUserAsync(http.GetSessionState().Epoch, new Uri(server.BaseUrl), new[] { Cookie("access_token", "OTHER", host) }));
    }

    [Fact]
    public async Task IdentifyUser_WhenTheServerCannotTell_Throws_InsteadOfAnswering()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
            await ctx.WriteJsonAsync(502, "Bad Gateway", "{}"));
        var (http, _) = SignedIn(server.BaseUrl);
        await Assert.ThrowsAsync<ApiException>(() => http.IdentifyUserAsync(http.GetSessionState().Epoch, new Uri(server.BaseUrl), new[] { Cookie("access_token", "X", new Uri(server.BaseUrl).Host) }));
    }

    // ---- R5-01: the identity check goes only to the page session's server, only while that session is current ----

    [Fact]
    public async Task IdentifyUser_AfterAServerSwitch_SendsNothing_ToEitherServer()
    {
        var askedA = 0;
        var askedB = 0;
        await using var a = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            Interlocked.Increment(ref askedA);
            await ctx.WriteJsonAsync(200, "OK", "{\"authenticated\":true,\"user\":{\"id\":\"u-owner\"}}");
        });
        await using var b = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            Interlocked.Increment(ref askedB);
            await ctx.WriteJsonAsync(200, "OK", "{\"authenticated\":true,\"user\":{\"id\":\"u-owner\"}}");
        });
        var (http, _) = SignedIn(a.BaseUrl);
        var page = http.GetSessionState();         // the page session: its sign-in and its server
        var originA = page.Origin!;
        var host = new Uri(a.BaseUrl).Host;

        Assert.Equal("u-owner", await http.IdentifyUserAsync(page.Epoch, originA, new[] { Cookie("access_token", "X", host) }));
        Assert.Equal(1, askedA);

        http.SetServerUrl(b.BaseUrl);              // the user switches servers (LoginForm does this before authorizing)
        await Assert.ThrowsAsync<SessionChangedException>(() =>
            http.IdentifyUserAsync(page.Epoch, originA, new[] { Cookie("access_token", "X", host) }));
        Assert.Equal(1, askedA);
        Assert.Equal(0, askedB);
    }

    [Fact]
    public async Task IdentifyUser_AfterANewSignIn_OrDuringASignOut_SendsNothing()
    {
        var asked = 0;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            Interlocked.Increment(ref asked);
            await ctx.WriteJsonAsync(200, "OK", "{\"authenticated\":true,\"user\":{\"id\":\"u-owner\"}}");
        });
        var (http, _) = SignedIn(server.BaseUrl);
        var host = new Uri(server.BaseUrl).Host;
        var page = http.GetSessionState();

        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B", host) }, "other");
        await Assert.ThrowsAsync<SessionChangedException>(() =>
            http.IdentifyUserAsync(page.Epoch, page.Origin!, new[] { Cookie("access_token", "X", host) }));

        var current = http.GetSessionState();
        http.BeginSignOut();
        await Assert.ThrowsAsync<SessionChangedException>(() =>
            http.IdentifyUserAsync(current.Epoch, current.Origin!, new[] { Cookie("access_token", "X", host) }));
        Assert.Equal(0, asked);
    }

    [Fact]
    public async Task IdentifyUser_AsksThePageSessionsServer_AtItsIdentityPath()
    {
        string? seen = null;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            seen = req.Path;
            await ctx.WriteJsonAsync(200, "OK", "{\"authenticated\":true,\"user\":{\"id\":\"u-owner\"}}");
        });
        // The server setting carries a path; the check is built from the page session's origin only.
        var (http, _) = SignedIn(server.BaseUrl + "/sub");
        var page = http.GetSessionState();
        Assert.Equal("u-owner", await http.IdentifyUserAsync(page.Epoch, page.Origin!, new[] { Cookie("access_token", "X", new Uri(server.BaseUrl).Host) }));
        Assert.Equal("/api/family/me", seen);
    }

    // ---- R5-02: only family-hub's contract counts as an answer ----

    [Theory]
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":\"u-1\",\"name\":\"owner\"}}", "u-1")]
    [InlineData("{\"authenticated\":false}", null)]
    [InlineData("{\"authenticated\":false,\"user\":{\"id\":\"u-1\"}}", null)]
    public void ParseIdentity_AcceptsOnlyTheContract(string json, string? expected)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        Assert.Equal(expected, OrangeHubHttpClient.ParseIdentity(doc.RootElement));
    }

    [Theory]
    [InlineData("{\"user\":{\"id\":\"u-1\"}}")]                              // no authenticated
    [InlineData("{\"authenticated\":\"true\",\"user\":{\"id\":\"u-1\"}}")]   // not a boolean
    [InlineData("{\"authenticated\":1,\"user\":{\"id\":\"u-1\"}}")]
    [InlineData("{\"authenticated\":null,\"user\":{\"id\":\"u-1\"}}")]
    [InlineData("{\"authenticated\":true}")]                                  // no user
    [InlineData("{\"authenticated\":true,\"user\":null}")]
    [InlineData("{\"authenticated\":true,\"user\":\"u-1\"}")]
    [InlineData("{\"authenticated\":true,\"user\":{}}")]                      // no id
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":null}}")]
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":{}}}")]
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":42}}")]
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":[\"u-1\"]}}")]
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":\"\"}}")]
    [InlineData("{\"authenticated\":true,\"user\":{\"id\":\"   \"}}")]
    [InlineData("[]")]
    [InlineData("\"u-1\"")]
    public void ParseIdentity_AnythingElse_CannotTell(string json)
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        Assert.Throws<InvalidOperationException>(() => OrangeHubHttpClient.ParseIdentity(doc.RootElement));
    }

    [Fact]
    public async Task IdentifyUser_TheSameMalformedAnswerTwice_IsNeverEvidenceOfTheSameUser()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
            await ctx.WriteJsonAsync(200, "OK", "{\"user\":{\"id\":null}}"));
        var (http, _) = SignedIn(server.BaseUrl);
        var page = http.GetSessionState();
        var host = new Uri(server.BaseUrl).Host;
        await Assert.ThrowsAsync<InvalidOperationException>(() => http.IdentifyUserAsync(page.Epoch, page.Origin!, new[] { Cookie("access_token", "OLD", host) }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => http.IdentifyUserAsync(page.Epoch, page.Origin!, new[] { Cookie("access_token", "NEW", host) }));
    }

    [Fact]
    public void Renewal_IsWrittenOnlyToTheVersionItWasCheckedAgainst()
    {
        var (http, store) = SignedIn();
        var read = http.GetSessionState();
        var renewed = http.TryRenewSession(read, new[] { Cookie("access_token", "A2") });

        Assert.NotNull(renewed);
        Assert.Equal(read.Epoch, renewed!.Epoch);
        Assert.True(renewed.Revision > read.Revision);
        Assert.Equal("A2", Value(http));
        Assert.Equal("A2", Assert.Single(store.Saved!.Cookies).Value);

        Assert.Null(http.TryRenewSession(read, new[] { Cookie("access_token", "STALE") }));   // older revision
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "other");
        Assert.Null(http.TryRenewSession(renewed, new[] { Cookie("access_token", "A3") }));  // another sign-in
        Assert.Equal("B", Value(http));
    }

    [Fact]
    public void Renewal_DuringASignOut_IsRefused()
    {
        var (http, store) = SignedIn();
        var read = http.GetSessionState();
        http.BeginSignOut();
        Assert.Null(http.TryRenewSession(read, new[] { Cookie("access_token", "A2") }));
        Assert.Null(store.Saved);
    }

    [Fact]
    public void ExpiryOnlyRenewal_IsWrittenBack()
    {
        var (http, store) = SignedIn();
        var read = http.GetSessionState();
        var later = Cookie("access_token", "A") with { ExpiresUtc = DateTimeOffset.UtcNow.AddDays(60) };
        var renewed = http.TryRenewSession(read, new[] { later });
        Assert.NotNull(renewed);
        Assert.True(renewed!.Revision > read.Revision);
        Assert.True(store.Saved!.Cookies.Single().ExpiresUtc > DateTimeOffset.UtcNow.AddDays(59));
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
