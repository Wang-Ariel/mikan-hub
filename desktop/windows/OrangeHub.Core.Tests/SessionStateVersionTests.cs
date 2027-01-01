using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>Session epoch/revision and the conditional writes the main window's read-back relies on.</summary>
public sealed class SessionStateVersionTests
{
    private const string Server = "https://hub.mikanhub.local";
    private static readonly string[] Managed = { "access_token", "refresh_token" };

    private static StoredCookie Cookie(string name, string value) =>
        new(name, value, "hub.mikanhub.local", "/", DateTimeOffset.UtcNow.AddDays(30), false, true);

    private sealed class MemoryStore : ISessionStore
    {
        public StoredSession? Saved { get; set; }
        public Exception? SaveError { get; set; }
        public Exception? ClearError { get; set; }

        public StoredSession? Load() => Saved;

        public SessionLoadResult LoadDetailed() =>
            Saved is null ? new(SessionLoadStatus.NotFound, null) : new(SessionLoadStatus.Loaded, Saved);

        public void Save(StoredSession session)
        {
            if (SaveError is { } e) throw e;
            Saved = session;
        }

        public void Clear()
        {
            if (ClearError is { } e) throw e;
            Saved = null;
        }
    }

    private static (OrangeHubHttpClient Http, MemoryStore Store) SignedIn(params StoredCookie[] cookies)
    {
        var store = new MemoryStore
        {
            Saved = new StoredSession(Server, cookies.Length == 0 ? new[] { Cookie("access_token", "A") } : cookies, "owner", DateTimeOffset.UtcNow),
        };
        return (new OrangeHubHttpClient(store, Server), store);
    }

    private static string? Value(OrangeHubHttpClient http, string name = "access_token") =>
        http.GetSessionState().Cookies.FirstOrDefault(c => c.Name == name)?.Value;

    [Fact]
    public void EverySessionCommit_BumpsTheEpoch()
    {
        var (http, _) = SignedIn();
        var e0 = http.GetSessionState().Epoch;

        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");
        var e1 = http.GetSessionState().Epoch;
        Assert.True(e1 > e0);

        http.InvalidateSessionOnUnauthorized();
        var e2 = http.GetSessionState().Epoch;
        Assert.True(e2 > e1);

        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "C") }, "owner");
        http.ClearSession();
        var e3 = http.GetSessionState().Epoch;
        Assert.True(e3 > e2 + 1);

        http.SetServerUrl("https://other.mikanhub.local", clearCookiesIfChanged: false);
        Assert.True(http.GetSessionState().Epoch > e3);
    }

    [Fact]
    public void SameServerUrl_KeepsTheEpoch()
    {
        var (http, _) = SignedIn();
        var before = http.GetSessionState();
        http.SetServerUrl(Server + "/", clearCookiesIfChanged: true);
        Assert.Equal(before.Epoch, http.GetSessionState().Epoch);
        Assert.Equal("A", Value(http));
    }

    [Fact]
    public void ConditionalReplace_AfterANewSignIn_ChangesNothing()
    {
        var (http, store) = SignedIn();
        var readBefore = http.GetSessionState();
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");

        Assert.False(http.TryReplaceSessionCookies(readBefore, Managed, new[] { Cookie("access_token", "C") }));
        Assert.Equal("B", Value(http));
        Assert.Equal("B", Assert.Single(store.Saved!.Cookies).Value);
    }

    [Fact]
    public void ConditionalReplace_AfterTheCookiesChanged_ChangesNothing()
    {
        var (http, _) = SignedIn();
        var first = http.GetSessionState();
        Assert.True(http.TryReplaceSessionCookies(first, Managed, new[] { Cookie("access_token", "B") }));

        // A second writer still holding the first read must not overwrite B.
        Assert.False(http.TryReplaceSessionCookies(first, Managed, new[] { Cookie("access_token", "C") }));
        Assert.Equal("B", Value(http));
    }

    [Fact]
    public void ConditionalReplace_KeepsOtherCookies_AndKeepsTheEpoch()
    {
        var (http, store) = SignedIn(Cookie("access_token", "A"), Cookie("hub_pref", "x"));
        var read = http.GetSessionState();
        Assert.True(http.TryReplaceSessionCookies(read, Managed, new[] { Cookie("access_token", "B"), Cookie("refresh_token", "R") }));

        var after = http.GetSessionState();
        Assert.Equal(read.Epoch, after.Epoch);
        Assert.True(after.Revision > read.Revision);
        Assert.Equal("B", Value(http));
        Assert.Equal("R", Value(http, "refresh_token"));
        Assert.Equal("x", Value(http, "hub_pref"));
        Assert.Equal(3, store.Saved!.Cookies.Count);
    }

    [Fact]
    public void ConditionalReplace_WhenSavingFails_Throws_AndLeavesTheSessionUntouched()
    {
        var (http, store) = SignedIn();
        var read = http.GetSessionState();
        store.SaveError = new IOException("disk full");

        Assert.Throws<IOException>(() => http.TryReplaceSessionCookies(read, Managed, new[] { Cookie("access_token", "B") }));
        Assert.Equal(read.Revision, http.GetSessionState().Revision);
        Assert.Equal("A", Value(http));
    }

    [Fact]
    public void ConditionalClear_OfAnOlderSession_ChangesNothing()
    {
        var (http, store) = SignedIn();
        var old = http.GetSessionState();
        http.ReplaceAndPersistSessionCookies(new[] { Cookie("access_token", "B") }, "owner");

        Assert.False(http.TryClearSession(old.Epoch));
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
        Assert.Equal(read.Epoch, http.GetSessionState().Epoch);
        Assert.NotNull(store.Saved);

        store.ClearError = null;
        Assert.True(http.TryClearSession(read.Epoch));
        Assert.False(http.HasSessionCookies);
        Assert.Null(store.Saved);
        Assert.True(http.GetSessionState().Epoch > read.Epoch);
    }
}
