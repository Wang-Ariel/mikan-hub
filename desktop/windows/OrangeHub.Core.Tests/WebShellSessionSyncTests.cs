using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellSessionSyncTests
{
    private static readonly DateTimeOffset Now = new(2027, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly Uri Origin = new("https://hub.mikanhub.local/");

    private static StoredCookie Token(string value, string name = "access_token") =>
        new(name, value, "hub.mikanhub.local", "/", Now.AddDays(30), false, true);

    private sealed class FakeJar : IWebShellCookieJar
    {
        public List<WebShellCookieDescriptor> Cookies { get; } = new();
        public TaskCompletionSource? Gate { get; set; }
        public Exception? ReadError { get; set; }
        public int Reads { get; private set; }
        public int DeleteAllCalls { get; private set; }

        public async Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync()
        {
            Reads++;
            var snapshot = Cookies.ToList();
            if (Gate is { } gate)
            {
                await gate.Task;
            }

            if (ReadError is { } error)
            {
                throw error;
            }

            return snapshot;
        }

        public void Set(WebShellCookieDescriptor cookie)
        {
            Cookies.RemoveAll(c => c.Name == cookie.Name && c.Path == cookie.Path);
            Cookies.Add(cookie);
        }

        public void Delete(WebShellCookieDescriptor cookie) =>
            Cookies.RemoveAll(c => c.Name == cookie.Name && c.Domain == cookie.Domain && c.Path == cookie.Path);

        public void DeleteAll()
        {
            DeleteAllCalls++;
            Cookies.Clear();
        }

        public string? Value(string name = "access_token") => Cookies.FirstOrDefault(c => c.Name == name)?.Value;
    }

    private sealed class FakeTray : IWebShellTraySession
    {
        public List<StoredCookie> Cookies { get; } = new();
        public Exception? WriteError { get; set; }
        public int Persists { get; private set; }
        public int Clears { get; private set; }

        public IReadOnlyList<StoredCookie> Current() => Cookies.ToList();

        public void Persist(IReadOnlyList<StoredCookie> cookies)
        {
            if (WriteError is { } e) throw e;
            Persists++;
            foreach (var c in cookies)
            {
                Cookies.RemoveAll(x => x.Name == c.Name);
                Cookies.Add(c);
            }
        }

        public void Clear()
        {
            if (WriteError is { } e) throw e;
            Clears++;
            Cookies.Clear();
        }

        public string? Value(string name = "access_token") => Cookies.FirstOrDefault(c => c.Name == name)?.Value;
    }

    private static (WebShellSessionSync Sync, FakeJar Jar, FakeTray Tray) Create(string trayValue = "A")
    {
        var jar = new FakeJar();
        var tray = new FakeTray();
        tray.Cookies.Add(Token(trayValue));
        return (new WebShellSessionSync(jar, tray, () => Now), jar, tray);
    }

    private static void SetWeb(FakeJar jar, string value) =>
        jar.Set(new WebShellCookieDescriptor("access_token", value, ".hub.mikanhub.local", "/", Now.AddDays(30), false, true, WebShellCookieSameSite.Lax));

    [Fact]
    public async Task Begin_StartsFromAnEmptyStore_AndInjectsTheTraySession()
    {
        var (sync, jar, _) = Create();
        jar.Cookies.Add(new WebShellCookieDescriptor("leftover", "x", ".tracker.example", "/", null, false, false, WebShellCookieSameSite.Lax));
        await sync.BeginAsync(Origin);
        Assert.True(sync.IsActive);
        Assert.Equal(1, jar.DeleteAllCalls);
        Assert.Equal("A", Assert.Single(jar.Cookies).Value);
    }

    [Fact]
    public async Task Begin_WithoutUsableTrayCookie_Throws()
    {
        var jar = new FakeJar();
        var sync = new WebShellSessionSync(jar, new FakeTray(), () => Now);
        await Assert.ThrowsAsync<InvalidOperationException>(() => sync.BeginAsync(Origin));
        Assert.False(sync.IsActive);
    }

    // ---- W02: re-login / reset never clears the new session ----

    [Fact]
    public async Task AfterReset_LateNavigationReadBack_IsSkipped_AndNewSessionSurvives()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);

        // Tray signs in again (new session B): the window is reset, its page cookies are cleared.
        tray.Cookies.Clear();
        tray.Cookies.Add(Token("B"));
        sync.Reset();

        // The about:blank navigation of the reset completes and triggers a read-back.
        var outcome = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, outcome.Kind);
        Assert.Equal(0, tray.Clears);
        Assert.Equal("B", tray.Value());
    }

    [Fact]
    public async Task ReadBackStartedBeforeReset_IsDiscarded()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        jar.Gate = new TaskCompletionSource();
        var pending = sync.SyncAsync();

        tray.Cookies.Clear();
        tray.Cookies.Add(Token("B"));
        sync.Reset(); // page cookies gone, new tray session
        jar.Gate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.Stale, (await pending).Kind);
        Assert.Equal(0, tray.Clears);
        Assert.Equal("B", tray.Value());
    }

    [Fact]
    public async Task ReadBackFromAnOldSession_CannotAffectTheNextOne()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        jar.Gate = new TaskCompletionSource();
        var pending = sync.SyncAsync();

        sync.Reset();
        tray.Cookies.Clear();
        tray.Cookies.Add(Token("B"));
        jar.Gate.SetResult();
        jar.Gate = null;
        Assert.Equal(WebShellSyncOutcomeKind.Stale, (await pending).Kind);

        await sync.BeginAsync(Origin);
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, (await sync.SyncAsync()).Kind);
        Assert.Equal("B", jar.Value());
        Assert.Equal("B", tray.Value());
    }

    [Fact]
    public async Task TrayLostItsSession_IsReported_SoTheWindowIsReset()
    {
        var (sync, _, tray) = Create();
        await sync.BeginAsync(Origin);
        tray.Cookies.Clear(); // e.g. server switch in the login window, then sign-in cancelled
        Assert.Equal(WebShellSyncOutcomeKind.TraySignedOut, (await sync.SyncAsync()).Kind);
    }

    // ---- W07: who renewed ----

    [Fact]
    public async Task TrayRotation_IsPushedIntoThePage_NotRolledBack()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        tray.Cookies.Clear();
        tray.Cookies.Add(Token("B"));

        Assert.Equal(WebShellSyncOutcomeKind.PushedTrayRenewal, (await sync.SyncAsync()).Kind);
        Assert.Equal("B", tray.Value());
        Assert.Equal("B", jar.Value());
        Assert.Equal(0, tray.Persists);
    }

    [Fact]
    public async Task PageRenewal_IsPersisted()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        SetWeb(jar, "C");

        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, (await sync.SyncAsync()).Kind);
        Assert.Equal("C", tray.Value());
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, (await sync.SyncAsync()).Kind);
    }

    [Fact]
    public async Task BothChanged_IsAConflict_TrayWins_AndNeedsAttention()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        tray.Cookies.Clear();
        tray.Cookies.Add(Token("B"));
        SetWeb(jar, "C");

        var outcome = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.Conflict, outcome.Kind);
        Assert.True(outcome.NeedsUserAttention);
        Assert.Equal("B", jar.Value());
        Assert.Equal("B", tray.Value());
    }

    [Fact]
    public async Task ReopenBeforeReadBack_KeepsThePageRenewal()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        SetWeb(jar, "C");

        await sync.BeginAsync(Origin); // --open / tray reopen
        Assert.Equal("C", tray.Value());
        Assert.Equal("C", jar.Value());
    }

    [Fact]
    public async Task ReadFailure_IsReported()
    {
        var (sync, jar, _) = Create();
        await sync.BeginAsync(Origin);
        jar.ReadError = new InvalidOperationException("boom");
        var outcome = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, outcome.Kind);
        Assert.True(outcome.NeedsUserAttention);
        Assert.Contains("boom", outcome.UserMessage);
    }

    [Fact]
    public async Task WriteFailure_IsReported()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        SetWeb(jar, "C");
        tray.WriteError = new IOException("disk full");
        var outcome = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.WriteFailed, outcome.Kind);
        Assert.Contains("disk full", outcome.UserMessage);
    }

    [Fact]
    public async Task ExpiredPageCookie_IsASignOut()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        jar.Cookies.Clear();
        jar.Set(new WebShellCookieDescriptor("access_token", "A", "hub.mikanhub.local", "/", Now.AddSeconds(-1), false, true, WebShellCookieSameSite.Lax));
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, (await sync.SyncAsync()).Kind);
        Assert.Empty(tray.Cookies);
        Assert.False(sync.IsActive);
    }

    [Fact]
    public async Task ConcurrentCallers_ShareOneReadBack()
    {
        var (sync, jar, _) = Create();
        await sync.BeginAsync(Origin);
        jar.Gate = new TaskCompletionSource();
        var reads = jar.Reads;
        var first = sync.SyncAsync();
        var second = sync.SyncAsync();
        Assert.Same(first, second);
        jar.Gate.SetResult();
        await first;
        Assert.Equal(reads + 1, jar.Reads);
    }

    // ---- W09: final read-back before exit ----

    [Fact]
    public async Task SignOutThenImmediateExit_ClearsTheTray()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        jar.Cookies.Clear(); // page signed out, reload not finished yet
        var outcome = await sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, outcome.Kind);
        Assert.Empty(tray.Cookies);
    }

    [Fact]
    public async Task RenewalThenImmediateExit_IsPersisted()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        SetWeb(jar, "C");
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, (await sync.FinalSyncAsync(TimeSpan.FromSeconds(5))).Kind);
        Assert.Equal("C", tray.Value());
    }

    [Fact]
    public async Task ExitDuringARunningReadBack_WaitsAndReadsAgain()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        jar.Gate = new TaskCompletionSource();
        var running = sync.SyncAsync();       // snapshot taken before the sign-out below
        jar.Cookies.Clear();                  // page signs out while that read-back is running
        var final = sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        jar.Gate.SetResult();
        jar.Gate = null;

        Assert.Equal(WebShellSyncOutcomeKind.NoChange, (await running).Kind);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, (await final).Kind);
        Assert.Empty(tray.Cookies);
    }

    [Fact]
    public async Task FinalReadBack_TimesOut_Explicitly()
    {
        var (sync, jar, _) = Create();
        await sync.BeginAsync(Origin);
        jar.Gate = new TaskCompletionSource();
        var outcome = await sync.FinalSyncAsync(TimeSpan.FromMilliseconds(50));
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, outcome.Kind);
        Assert.True(outcome.NeedsUserAttention);
        jar.Gate.SetResult();
    }

    [Fact]
    public async Task ServerChange_ClearsTheStore()
    {
        var (sync, jar, tray) = Create();
        await sync.BeginAsync(Origin);
        var calls = jar.DeleteAllCalls;
        tray.Cookies.Clear();
        tray.Cookies.Add(new StoredCookie("access_token", "X", "other.mikanhub.local", "/", Now.AddDays(1), false, true));
        await sync.BeginAsync(new Uri("https://other.mikanhub.local/"));
        Assert.Equal(calls + 1, jar.DeleteAllCalls);
        Assert.Equal("X", Assert.Single(jar.Cookies).Value);
    }
}
