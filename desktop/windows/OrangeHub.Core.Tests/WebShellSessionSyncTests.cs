using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>
/// The session synchronizer with in-memory sides. Timing tests pause the page read (<see cref="FakeJar.Gate"/>,
/// after the page cookies were taken) or a tray write (<see cref="FakeTray.WriteGate"/>) and commit tray changes
/// in between, in the orders described by review R2-01 to R2-04.
/// </summary>
public sealed class WebShellSessionSyncTests
{
    private static readonly DateTimeOffset Now = new(2027, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly Uri Origin = new("https://hub.mikanhub.local/");

    private static StoredCookie Token(string value, string name = "access_token") =>
        new(name, value, "hub.mikanhub.local", "/", Now.AddDays(30), false, true);

    private sealed class FakeJar : IWebShellCookieJar
    {
        public List<WebShellCookieDescriptor> Cookies { get; } = new();
        public bool IsReady { get; set; } = true;
        public TaskCompletionSource? Gate { get; set; }
        public Exception? ReadError { get; set; }
        public Exception? DeleteAllError { get; set; }
        public Exception? SetError { get; set; }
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
            if (SetError is { } e) throw e;
            Cookies.RemoveAll(c => c.Name == cookie.Name && c.Path == cookie.Path);
            Cookies.Add(cookie);
        }

        public void Delete(WebShellCookieDescriptor cookie) =>
            Cookies.RemoveAll(c => c.Name == cookie.Name && c.Domain == cookie.Domain && c.Path == cookie.Path);

        public void DeleteAll()
        {
            DeleteAllCalls++;
            if (DeleteAllError is { } e) throw e;
            Cookies.Clear();
        }

        public string? Value(string name = "access_token") => Cookies.FirstOrDefault(c => c.Name == name)?.Value;

        /// <summary>The page itself changes a session cookie (as WebView2 reports it back).</summary>
        public void PageSets(string value, string name = "access_token")
        {
            Cookies.RemoveAll(c => c.Name == name);
            Cookies.Add(new WebShellCookieDescriptor(name, value, ".hub.mikanhub.local", "/", Now.AddDays(30), false, true, WebShellCookieSameSite.Lax));
        }

        /// <summary>The page signs out (the server cleared the session cookies).</summary>
        public void PageSignsOut() => Cookies.RemoveAll(c => c.Name is "access_token" or "refresh_token");
    }

    /// <summary>Models OrangeHubHttpClient: epoch per committed session, revision per cookie change, conditional writes.</summary>
    private sealed class FakeTray : IWebShellTraySession
    {
        private long _epoch = 1;
        private long _revision = 1;

        public List<StoredCookie> Cookies { get; } = new();
        public TaskCompletionSource? WriteGate { get; set; }
        public Exception? PersistError { get; set; }
        public Exception? ClearError { get; set; }
        public int Persists { get; private set; }
        public int Clears { get; private set; }

        public SessionStateSnapshot Read() => new(_epoch, _revision, Cookies.ToList());

        public void CommitSignIn(params StoredCookie[] cookies)
        {
            Cookies.Clear();
            Cookies.AddRange(cookies);
            _epoch++;
            _revision++;
        }

        public void CommitSignOut() => CommitSignIn();

        public void Rotate(StoredCookie cookie)
        {
            Cookies.RemoveAll(c => c.Name == cookie.Name);
            Cookies.Add(cookie);
            _revision++;
        }

        public async Task<bool> TryPersistAsync(SessionStateSnapshot read, IReadOnlyList<StoredCookie> sessionCookies)
        {
            if (WriteGate is { } gate) await gate.Task;
            if (read.Epoch != _epoch || read.Revision != _revision) return false;
            if (PersistError is { } e) throw e;
            Cookies.RemoveAll(c => c.Name is "access_token" or "refresh_token");
            Cookies.AddRange(sessionCookies);
            _revision++;
            Persists++;
            return true;
        }

        public async Task<bool> TryClearAsync(long epoch)
        {
            if (WriteGate is { } gate) await gate.Task;
            if (epoch != _epoch) return false;
            if (ClearError is { } e) throw e;
            Cookies.Clear();
            _epoch++;
            _revision++;
            Clears++;
            return true;
        }

        public string? Value(string name = "access_token") => Cookies.FirstOrDefault(c => c.Name == name)?.Value;
    }

    private static async Task<(WebShellSessionSync Sync, FakeJar Jar, FakeTray Tray)> StartedAsync(params StoredCookie[] cookies)
    {
        var jar = new FakeJar();
        var tray = new FakeTray();
        tray.Cookies.AddRange(cookies.Length == 0 ? new[] { Token("A") } : cookies);
        var sync = new WebShellSessionSync(jar, tray, () => Now);
        var begin = await sync.BeginAsync(Origin);
        Assert.True(begin.Started, begin.Outcome.ToString());
        return (sync, jar, tray);
    }

    private static async Task<WebShellSyncOutcomeKind> Kind(Task<WebShellSyncOutcome> task) => (await task).Kind;

    // ---- opening ----

    [Fact]
    public async Task Begin_StartsFromAnEmptyStore_AndInjectsTheTraySession()
    {
        var jar = new FakeJar();
        jar.Cookies.Add(new WebShellCookieDescriptor("leftover", "x", ".tracker.example", "/", null, false, false, WebShellCookieSameSite.Lax));
        var tray = new FakeTray();
        tray.Cookies.Add(Token("A"));
        var sync = new WebShellSessionSync(jar, tray, () => Now);

        var begin = await sync.BeginAsync(Origin);

        Assert.True(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.PageStarted, begin.Outcome.Kind);
        Assert.True(sync.IsActive);
        Assert.True(jar.DeleteAllCalls >= 1);
        Assert.Equal("A", Assert.Single(jar.Cookies).Value);
        Assert.False(sync.HasPendingPageClear);
    }

    [Fact]
    public async Task Begin_WithoutUsableTraySession_DoesNotStart()
    {
        var sync = new WebShellSessionSync(new FakeJar(), new FakeTray(), () => Now);
        var begin = await sync.BeginAsync(Origin);
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.NoTraySession, begin.Outcome.Kind);
        Assert.True(begin.Outcome.NeedsUserAttention);
        Assert.False(sync.IsActive);
    }

    [Fact]
    public async Task Begin_BeforeWebViewRuns_DoesNotStart()
    {
        var tray = new FakeTray();
        tray.Cookies.Add(Token("A"));
        var sync = new WebShellSessionSync(new FakeJar { IsReady = false }, tray, () => Now);
        var begin = await sync.BeginAsync(Origin);
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.PageUpdateFailed, begin.Outcome.Kind);
    }

    [Fact]
    public async Task Begin_ForAnotherOrigin_StartsFromAnEmptyStore()
    {
        var (sync, jar, _) = await StartedAsync();
        jar.PageSets("page-only", "family_ui");
        var begin = await sync.BeginAsync(new Uri("https://other.mikanhub.local/"));
        Assert.False(begin.Started); // the tray cookies belong to the first host
        Assert.Empty(jar.Cookies);
    }

    // ---- per-cookie reconcile ----

    [Fact]
    public async Task Unchanged_IsNoChange()
    {
        var (sync, _, tray) = await StartedAsync();
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(sync.SyncAsync()));
        Assert.Equal(0, tray.Persists);
    }

    [Fact]
    public async Task PageRenewal_IsPersisted()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(sync.SyncAsync()));
        Assert.Equal("C", tray.Value());
        Assert.Equal("hub.mikanhub.local", tray.Cookies.Single().Domain);
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(sync.SyncAsync()));
    }

    [Fact]
    public async Task TrayRotation_IsPushedToThePage_NotRolledBack()
    {
        var (sync, jar, tray) = await StartedAsync();
        tray.Rotate(Token("B"));
        Assert.Equal(WebShellSyncOutcomeKind.PushedTrayRenewal, await Kind(sync.SyncAsync()));
        Assert.Equal("B", jar.Value());
        Assert.Equal("B", tray.Value());
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(sync.SyncAsync()));
    }

    [Fact]
    public async Task SameCookieChangedOnBothSides_IsAConflict_TrayWins()
    {
        var (sync, jar, tray) = await StartedAsync();
        tray.Rotate(Token("B"));
        jar.PageSets("C");
        var outcome = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.Conflict, outcome.Kind);
        Assert.True(outcome.NeedsUserAttention);
        Assert.Equal("B", jar.Value());
        Assert.Equal("B", tray.Value());
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(sync.SyncAsync()));
    }

    [Fact]
    public async Task MixedConflictAndPageRenewal_ResolvePerCookie_AndBothSidesEndEqual()
    {
        // R2-04: tray access A->B; page access A->C and refresh R->S.
        var (sync, jar, tray) = await StartedAsync(Token("A"), Token("R", "refresh_token"));
        tray.Rotate(Token("B"));
        jar.PageSets("C");
        jar.PageSets("S", "refresh_token");

        var first = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.Conflict, first.Kind);
        Assert.Equal("access_token", first.Detail);
        Assert.Equal(("B", "S"), (tray.Value(), tray.Value("refresh_token")));
        Assert.Equal(("B", "S"), (jar.Value(), jar.Value("refresh_token")));

        // The recorded snapshot matches both sides: nothing is rolled back afterwards.
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(sync.SyncAsync()));
        Assert.Equal(("B", "S"), (tray.Value(), tray.Value("refresh_token")));
        Assert.Equal(("B", "S"), (jar.Value(), jar.Value("refresh_token")));
    }

    [Fact]
    public async Task PageSignOut_ClearsTheTray_AndEndsThePageSession()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(sync.SyncAsync()));
        Assert.Empty(tray.Cookies);
        Assert.Equal(1, tray.Clears);
        Assert.False(sync.IsActive);
    }

    [Fact]
    public async Task FailedPushIntoThePage_IsRetriedInTheTraysFavour()
    {
        var (sync, jar, tray) = await StartedAsync();
        tray.Rotate(Token("B"));
        jar.PageSets("C");
        jar.SetError = new InvalidOperationException("page gone");
        Assert.Equal(WebShellSyncOutcomeKind.PageUpdateFailed, await Kind(sync.SyncAsync()));

        jar.SetError = null;
        Assert.Equal(WebShellSyncOutcomeKind.PushedTrayRenewal, await Kind(sync.SyncAsync()));
        Assert.Equal("B", jar.Value());
        Assert.Equal("B", tray.Value());
    }

    // ---- P0 timings (R2-01): a read-back never writes onto a session committed after it ----

    [Fact]
    public async Task ReadDelay_SignInCommittedBeforeTheUiResets_PageSignOutDoesNotClearTheNewSession()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        jar.Gate = new TaskCompletionSource();
        var readBack = sync.SyncAsync();          // has read the empty page, paused

        tray.CommitSignIn(Token("B"));            // the new sign-in is committed; the UI has not reset anything yet
        Assert.False(sync.IsActive);              // the commit itself ended the page session
        jar.Gate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal("B", tray.Value());
        Assert.Equal(0, tray.Clears);
        Assert.False(sync.HasPendingTrayClear);
    }

    [Fact]
    public async Task ReadDelay_SignInCommittedBeforeTheUiResets_PageRenewalIsNotPersistedOntoTheNewSession()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        jar.Gate = new TaskCompletionSource();
        var readBack = sync.SyncAsync();

        tray.CommitSignIn(Token("B"));
        jar.Gate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal("B", tray.Value());
        Assert.Equal(0, tray.Persists);
    }

    [Fact]
    public async Task SignInCommit_BetweenDecisionAndWrite_TheConditionalWriteIsRejected()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        tray.WriteGate = new TaskCompletionSource();
        var readBack = sync.SyncAsync();          // decided to persist C, the write is paused

        tray.CommitSignIn(Token("B"));
        tray.WriteGate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.Stale, await Kind(readBack));
        Assert.Equal("B", tray.Value());
        Assert.Equal(0, tray.Persists);

        // The next operation sees the new epoch and drops the old page session.
        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(sync.SyncAsync()));
        Assert.Empty(jar.Cookies);
    }

    [Fact]
    public async Task SignInCommit_BetweenDecisionAndClear_TheConditionalClearIsRejected()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        tray.WriteGate = new TaskCompletionSource();
        var readBack = sync.SyncAsync();          // decided to clear the tray, the clear is paused

        tray.CommitSignIn(Token("B"));
        tray.WriteGate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal("B", tray.Value());
        Assert.Equal(0, tray.Clears);
    }

    // ---- P0 timings (R2-02): reopening the window ----

    [Fact]
    public async Task Reopen_JoiningAReadThatSawTheOldCookie_DoesNotRestoreItAfterAPageSignOut()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.Gate = new TaskCompletionSource();
        var timer = sync.SyncAsync();             // has read A, paused
        jar.PageSignsOut();                       // the page signs out meanwhile
        var reopen = sync.BeginAsync(Origin);     // --open while that read is still running
        jar.Gate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(timer));
        var begin = await reopen;
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, begin.Outcome.Kind);
        Assert.Equal(2, jar.Reads);               // the open read the page again itself
        Assert.Null(jar.Value());                 // A was not written back
        Assert.Empty(tray.Cookies);
    }

    [Fact]
    public async Task Reopen_WhileTheTrayResetsAndSignsInAgain_TheOldOpenDoesNotActivate()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.Gate = new TaskCompletionSource();
        var reopen = sync.BeginAsync(Origin);     // reading the page, paused
        tray.CommitSignIn(Token("B"));            // sign-in committed
        var reset = sync.ResetAsync();            // the UI's reset is queued behind the open
        jar.Gate.SetResult();

        var begin = await reopen;
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, begin.Outcome.Kind);
        await reset;
        Assert.False(sync.IsActive);
        Assert.Empty(jar.Cookies);

        jar.Gate = null;
        var next = await sync.BeginAsync(Origin);
        Assert.True(next.Started);
        Assert.Equal("B", Assert.Single(jar.Cookies).Value);
    }

    [Fact]
    public async Task Reopen_WhenTheReadFails_StopsAndKeepsThePageUntouched()
    {
        var (sync, jar, _) = await StartedAsync();
        jar.PageSets("C");
        jar.ReadError = new InvalidOperationException("read failed");
        var begin = await sync.BeginAsync(Origin);
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, begin.Outcome.Kind);
        Assert.Equal("C", jar.Value());           // the page renewal was not overwritten with A
    }

    [Fact]
    public async Task Reopen_WhenPersistingThePageRenewalFails_StopsAndKeepsTheRenewalForTheRetry()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        tray.PersistError = new IOException("disk full");
        var begin = await sync.BeginAsync(Origin);
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.WriteFailed, begin.Outcome.Kind);
        Assert.Equal("C", jar.Value());
        Assert.Equal("A", tray.Value());

        tray.PersistError = null;
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(sync.SyncAsync()));
        Assert.Equal("C", tray.Value());
    }

    [Fact]
    public async Task Reopen_OfTheSameSession_KeepsThePageAfterAFreshRead()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        var begin = await sync.BeginAsync(Origin);
        Assert.True(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, begin.Outcome.Kind);
        Assert.Equal("C", tray.Value());
        Assert.Equal("C", jar.Value());
    }

    // ---- P0 timing: tray sign-out clears the page; a read of the old page is discarded ----

    [Fact]
    public async Task SignOutClear_DuringARead_DiscardsTheResult_AndTheResetClearsThePage()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        jar.Gate = new TaskCompletionSource();
        var readBack = sync.SyncAsync();

        tray.CommitSignOut();                     // tray sign-out committed
        var reset = sync.ResetAsync();
        jar.Gate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        await reset;
        Assert.Empty(tray.Cookies);
        Assert.Equal(0, tray.Persists);
        Assert.Empty(jar.Cookies);
        Assert.False(sync.IsActive);
    }

    [Fact]
    public async Task SignOutCommit_EndsThePageSessionAtOnce()
    {
        var (sync, _, tray) = await StartedAsync();
        tray.CommitSignOut();
        Assert.False(sync.IsActive);
    }

    // ---- pending clears (R2-03) ----

    [Fact]
    public async Task FailedTrayClear_StaysPending_AndARetryReallyClears()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        tray.ClearError = new UnauthorizedAccessException("locked");

        var first = await sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, first.Kind);
        Assert.True(first.BlocksExit);
        Assert.True(sync.HasPendingTrayClear);
        Assert.Equal("A", tray.Value());

        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(sync.SyncAsync()));

        tray.ClearError = null;
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(sync.SyncAsync()));
        Assert.Equal(1, tray.Clears);
        Assert.Empty(tray.Cookies);
        Assert.False(sync.HasPendingTrayClear);
    }

    [Fact]
    public async Task FinalSync_RetriesAPendingClear_AndReportsItsFailure()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        tray.ClearError = new UnauthorizedAccessException("locked");
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(sync.SyncAsync()));

        var final = await sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, final.Kind);
        Assert.True(final.BlocksExit);

        tray.ClearError = null;
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
        Assert.Empty(tray.Cookies);
    }

    [Fact]
    public async Task FinalSync_AfterAnInFlightFailedClear_DoesNotReportSuccess()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        tray.ClearError = new UnauthorizedAccessException("locked");
        jar.Gate = new TaskCompletionSource();
        var inFlight = sync.SyncAsync();
        var final = sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        jar.Gate.SetResult();

        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(inFlight));
        var outcome = await final;
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, outcome.Kind);
        Assert.True(outcome.NeedsUserAttention);
    }

    [Fact]
    public async Task PendingTrayClear_IsDropped_WhenAnotherSessionWasCommitted()
    {
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSignsOut();
        tray.ClearError = new UnauthorizedAccessException("locked");
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(sync.SyncAsync()));

        tray.ClearError = null;
        tray.CommitSignIn(Token("B"));
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(sync.SyncAsync()));
        Assert.Equal("B", tray.Value());
        Assert.False(sync.HasPendingTrayClear);
    }

    [Fact]
    public async Task FailedPageClear_StaysPending_AndIsRetried()
    {
        var (sync, jar, _) = await StartedAsync();
        jar.DeleteAllError = new InvalidOperationException("busy");
        Assert.Equal(WebShellSyncOutcomeKind.PageUpdateFailed, await Kind(sync.ResetAsync()));
        Assert.True(sync.HasPendingPageClear);
        Assert.Equal("A", jar.Value());

        jar.DeleteAllError = null;
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(sync.SyncAsync()));
        Assert.False(sync.HasPendingPageClear);
        Assert.Empty(jar.Cookies);
    }

    [Fact]
    public async Task PageClear_BeforeWebViewRuns_StaysPending_AndTheNextOpenClears()
    {
        var jar = new FakeJar { IsReady = false };
        var tray = new FakeTray();
        tray.Cookies.Add(Token("A"));
        var sync = new WebShellSessionSync(jar, tray, () => Now);
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(sync.ResetAsync()));
        Assert.True(sync.HasPendingPageClear);

        jar.IsReady = true;
        jar.Cookies.Add(new WebShellCookieDescriptor("leftover", "x", "hub.mikanhub.local", "/", null, false, false, WebShellCookieSameSite.Lax));
        Assert.True((await sync.BeginAsync(Origin)).Started);
        Assert.Equal("A", Assert.Single(jar.Cookies).Value);
    }

    // ---- queue ----

    [Fact]
    public async Task Callers_JoinAQueuedReadBack_ButNeverOneThatAlreadyRead()
    {
        var (sync, jar, _) = await StartedAsync();
        jar.Gate = new TaskCompletionSource();
        var running = sync.SyncAsync();
        var queued1 = sync.SyncAsync();
        var queued2 = sync.SyncAsync();
        Assert.NotSame(running, queued1);
        Assert.Same(queued1, queued2);
        jar.Gate.SetResult();
        await Task.WhenAll(running, queued1);
        Assert.Equal(2, jar.Reads);
    }

    [Fact]
    public async Task SlowTrayWrite_DoesNotBlockTheCaller_AndLaterOperationsWaitInTheQueue()
    {
        // R2-08: the DPAPI write is awaited (the App runs it on the thread pool); nothing waits synchronously.
        var (sync, jar, tray) = await StartedAsync();
        jar.PageSets("C");
        tray.WriteGate = new TaskCompletionSource();
        var readBack = sync.SyncAsync();
        var next = sync.SyncAsync();
        Assert.False(readBack.IsCompleted);
        Assert.False(next.IsCompleted);
        Assert.True(sync.IsActive);               // the caller's thread is free and can still query state
        Assert.Equal(1, jar.Reads);               // the queued read-back has not started yet

        tray.WriteGate.SetResult();
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(readBack));
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(next));
        Assert.Equal("C", tray.Value());
    }

    [Fact]
    public async Task FinalSync_TimesOut_AndARetryWaitsForTheSameOperation()
    {
        var (sync, jar, _) = await StartedAsync();
        jar.Gate = new TaskCompletionSource();
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(sync.FinalSyncAsync(TimeSpan.FromMilliseconds(50))));
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(sync.FinalSyncAsync(TimeSpan.FromMilliseconds(50))));
        Assert.Equal(1, jar.Reads);

        jar.Gate.SetResult();
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
    }
}
