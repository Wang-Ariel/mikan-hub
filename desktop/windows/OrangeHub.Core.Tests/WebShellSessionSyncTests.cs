using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>
/// The session synchronizer with in-memory sides. Timing tests pause the page read (<see cref="FakeJar.Gate"/>,
/// after the page cookies were taken), the page freeze, the identity check or the tray clear and commit tray or
/// page changes in between, in the orders of reviews R2, R3 and R4. A frozen page (stopped, about:blank) cannot
/// change its cookies until a new session is injected into it.
/// </summary>
public sealed class WebShellSessionSyncTests
{
    internal static readonly DateTimeOffset Now = new(2027, 1, 1, 0, 0, 0, TimeSpan.Zero);
    internal static readonly Uri Origin = new("https://hub.mikanhub.local/");

    internal static StoredCookie Token(string value, string name = "access_token", string path = "/") =>
        new(name, value, "hub.mikanhub.local", path, Now.AddDays(30), false, true);

    internal sealed class FakeJar : IWebShellCookieJar
    {
        public List<WebShellCookieDescriptor> Cookies { get; } = new();
        public bool IsReady { get; set; } = true;
        public TaskCompletionSource? Gate { get; set; }
        public Exception? ReadError { get; set; }
        public Exception? DeleteAllError { get; set; }
        public Exception? SetError { get; set; }
        public int Reads { get; private set; }
        public int DeleteAllCalls { get; private set; }
        public bool Frozen { get; private set; }
        public TaskCompletionSource? FreezeGate { get; set; }
        public Exception? FreezeError { get; set; }
        public List<string> Log { get; } = new();

        public async Task FreezeAsync()
        {
            Log.Add("freeze");
            if (FreezeGate is { } gate)
            {
                await gate.Task;
            }

            if (FreezeError is { } error)
            {
                throw error;
            }

            Frozen = true;
        }

        public async Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync()
        {
            Reads++;
            Log.Add("read");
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

        /// <summary>Observes every cookie the synchronizer writes into the page.</summary>
        public Action<WebShellCookieDescriptor>? OnSet { get; set; }

        public void Set(WebShellCookieDescriptor cookie)
        {
            if (SetError is { } e) throw e;
            OnSet?.Invoke(cookie);
            Frozen = false; // the window navigates to the new session's page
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

        /// <summary>The page itself sets a cookie (as WebView2 reports it back); a stopped page cannot.</summary>
        public bool PageSets(string value, string name = "access_token", string path = "/", bool httpOnly = true, DateTimeOffset? expires = null)
        {
            if (Frozen)
            {
                return false;
            }

            Cookies.RemoveAll(c => c.Name == name && c.Path == path);
            Cookies.Add(new WebShellCookieDescriptor(name, value, ".hub.mikanhub.local", path, expires ?? Now.AddDays(30), false, httpOnly, WebShellCookieSameSite.Lax));
            return true;
        }

        /// <summary>The page signs out (the server cleared the session cookies); a stopped page cannot.</summary>
        public bool PageSignsOut()
        {
            if (Frozen)
            {
                return false;
            }

            Cookies.RemoveAll(c => c.Name is "access_token" or "refresh_token");
            return true;
        }

        public void Release()
        {
            var gate = Gate;
            Gate = null;
            gate?.TrySetResult();
        }
    }

    /// <summary>Models OrangeHubHttpClient's published session: epoch per sign-in, revision per cookie change.</summary>
    internal sealed class FakeTray : IWebShellTraySession
    {
        private long _epoch = 1;
        private long _revision = 1;
        private bool _signingOut;

        public List<StoredCookie> Cookies { get; } = new();
        public Uri BaseUri { get; set; } = Origin;
        public TaskCompletionSource? ClearGate { get; set; }
        public Exception? ClearError { get; set; }
        public int Clears { get; private set; }
        public List<long> ClearedEpochs { get; } = new();

        /// <summary>Which user each token value signs in (unknown values sign in nobody).</summary>
        public Dictionary<string, string> Users { get; } = new() { ["A"] = "u-owner" };
        public TaskCompletionSource? IdentifyGate { get; set; }
        public Exception? IdentifyError { get; set; }
        public int Identifies { get; private set; }
        public Exception? RenewError { get; set; }
        public int Renews { get; private set; }

        public long Epoch => _epoch;

        public SessionStateSnapshot Read() =>
            new(_epoch, _revision, BaseUri, _signingOut ? Array.Empty<StoredCookie>() : Cookies.ToList());

        public void CommitSignIn(params StoredCookie[] cookies)
        {
            Cookies.Clear();
            Cookies.AddRange(cookies);
            _signingOut = false;
            _epoch++;
            _revision++;
        }

        public void CommitSignOut() => CommitSignIn();

        /// <summary>The start of a tray sign-out: the session is unusable locally, the cookies are still held.</summary>
        public void BeginSignOut()
        {
            _signingOut = true;
            _epoch++;
            _revision++;
        }

        public void SwitchServer(Uri server)
        {
            BaseUri = server;
            Cookies.Clear();
            _epoch++;
            _revision++;
        }

        /// <summary>A rotation of the session cookie by the server: same sign-in, new revision.</summary>
        public void Rotate(StoredCookie cookie)
        {
            Cookies.RemoveAll(c => c.Name == cookie.Name);
            Cookies.Add(cookie);
            _revision++;
        }

        public async Task<long?> TryClearAsync(long epoch)
        {
            if (ClearGate is { } gate) await gate.Task;
            if (epoch != _epoch) return null;
            if (ClearError is { } e) throw e;
            Cookies.Clear();
            _signingOut = false;
            _epoch++;
            _revision++;
            Clears++;
            ClearedEpochs.Add(epoch);
            return _epoch;
        }

        /// <summary>Servers asked, in order (only questions actually sent).</summary>
        public List<Uri> IdentifyServers { get; } = new();

        /// <summary>Questions refused because the page session they were bound to was over (nothing sent).</summary>
        public int IdentifyRefused { get; private set; }

        /// <summary>
        /// Runs once when the next question reaches the client, before it checks its binding: a commit made on
        /// another thread between the synchronizer's own check and the send.
        /// </summary>
        public Action? BeforeNextIdentify { get; set; }

        /// <summary>Like OrangeHubHttpClient.IdentifyUserAsync: bound to the page session's sign-in and server.</summary>
        public async Task<string?> IdentifyAsync(long epoch, Uri origin, IReadOnlyList<StoredCookie> cookies)
        {
            var before = BeforeNextIdentify;
            BeforeNextIdentify = null;
            before?.Invoke();
            if (epoch != _epoch || _signingOut || !WebShellNavigationPolicy.OriginEquals(BaseUri, origin))
            {
                IdentifyRefused++;
                throw new SessionChangedException("page session over");
            }

            Identifies++;
            IdentifyServers.Add(origin);
            if (IdentifyGate is { } gate) await gate.Task;
            if (IdentifyError is { } e) throw e;
            var value = cookies.FirstOrDefault(c => c.Name == "access_token")?.Value;
            return value is not null && Users.TryGetValue(value, out var user) ? user : null;
        }

        public Task<SessionStateSnapshot?> TryRenewAsync(SessionStateSnapshot expected, IReadOnlyList<StoredCookie> renewed)
        {
            if (expected.Epoch != _epoch || expected.Revision != _revision || _signingOut)
            {
                return Task.FromResult<SessionStateSnapshot?>(null);
            }

            if (RenewError is { } e) throw e;
            foreach (var cookie in renewed)
            {
                Cookies.RemoveAll(c => c.Name == cookie.Name && c.Path == cookie.Path);
                Cookies.Add(cookie);
            }

            _revision++;
            Renews++;
            return Task.FromResult<SessionStateSnapshot?>(Read());
        }

        public string? Value(string name = "access_token") => Cookies.FirstOrDefault(c => c.Name == name)?.Value;

        public void ReleaseIdentify()
        {
            var gate = IdentifyGate;
            IdentifyGate = null;
            gate?.TrySetResult();
        }

        public void ReleaseClear()
        {
            var gate = ClearGate;
            ClearGate = null;
            gate?.TrySetResult();
        }
    }

    private sealed class Harness
    {
        public Harness(params StoredCookie[] cookies)
        {
            Tray.Cookies.AddRange(cookies.Length == 0 ? new[] { Token("A") } : cookies);
            Sync = new WebShellSessionSync(Jar, Tray, () => Now);
            Sync.SignedOutInWeb += e => SignedOutEvents.Add(e);
            Sync.PageSessionEnded += () => PageEndedEvents++;
        }

        public FakeJar Jar { get; } = new();
        public FakeTray Tray { get; } = new();
        public WebShellSessionSync Sync { get; }
        public List<WebShellSignedOutInWeb> SignedOutEvents { get; } = new();
        public int PageEndedEvents { get; set; }

        public Task<WebShellBeginResult> Open() => Sync.BeginAsync(Origin, Tray.Read());

        public async Task<Harness> StartedAsync()
        {
            var begin = await Open();
            Assert.True(begin.Started, begin.Outcome.ToString());
            return this;
        }
    }

    private static async Task<Harness> Started(params StoredCookie[] cookies) => await new Harness(cookies).StartedAsync();

    private static async Task<WebShellSyncOutcomeKind> Kind(Task<WebShellSyncOutcome> task) => (await task).Kind;

    // ---- opening ----

    [Fact]
    public async Task Begin_StartsFromAnEmptyStore_AndInjectsTheTraySession()
    {
        var h = new Harness();
        h.Jar.Cookies.Add(new WebShellCookieDescriptor("leftover", "x", ".tracker.example", "/", null, false, false, WebShellCookieSameSite.Lax));
        var begin = await h.Open();
        Assert.True(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.PageStarted, begin.Outcome.Kind);
        Assert.True(h.Sync.IsActive);
        Assert.Equal("A", Assert.Single(h.Jar.Cookies).Value);
        Assert.False(h.Sync.HasPendingPageClear);
    }

    [Fact]
    public async Task Begin_WithoutUsableTraySession_DoesNotStart()
    {
        var sync = new WebShellSessionSync(new FakeJar(), new FakeTray(), () => Now);
        var begin = await sync.BeginAsync(Origin, new FakeTray().Read());
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.NoTraySession, begin.Outcome.Kind);
        Assert.False(sync.IsActive);
    }

    [Fact]
    public async Task Begin_BeforeWebViewRuns_DoesNotStart()
    {
        var h = new Harness();
        h.Jar.IsReady = false;
        var begin = await h.Open();
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.PageUpdateFailed, begin.Outcome.Kind);
    }

    [Fact]
    public async Task Reopen_OfTheSameSession_KeepsThePageAfterAFreshRead_WithoutInjectingAgain()
    {
        var h = await Started();
        var sets = h.Jar.Cookies.Count;
        h.Jar.PageSets("page-pref", "family_ui");
        var begin = await h.Open();
        Assert.True(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, begin.Outcome.Kind);
        Assert.Equal(1, h.Jar.Reads);
        Assert.Equal(sets + 1, h.Jar.Cookies.Count);
    }

    // ---- the page can only sign out ----

    [Fact]
    public async Task Unchanged_IsNoChange()
    {
        var h = await Started();
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(h.Sync.SyncAsync()));
        Assert.Equal(0, h.Tray.Clears);
    }

    [Fact]
    public async Task PageSignOut_ClearsTheTray_RaisesOneEvent_AndEndsThePageSession()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Empty(h.Tray.Cookies);
        Assert.Equal(1, h.Tray.Clears);
        var e = Assert.Single(h.SignedOutEvents);
        Assert.Equal(h.Tray.Epoch, e.EpochAfterClear);
        Assert.False(h.Sync.IsActive);
        Assert.Equal(1, h.PageEndedEvents);
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(h.Sync.SyncAsync()));
        Assert.Single(h.SignedOutEvents);
    }

    [Fact]
    public async Task PageSigningInOnItsOwn_IsASignOutOfTheTraySession_NeverAdopted()
    {
        // E.g. a Pingvin sign-in inside the page: another account's cookie must never reach the tray.
        var h = await Started();
        h.Jar.PageSets("OTHER-ACCOUNT");
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Empty(h.Tray.Cookies);
        Assert.Empty(h.Jar.Cookies);
    }

    [Fact]
    public async Task ExtraPageCookies_IncludingAPathScopedRefreshToken_DoNotMatter()
    {
        // R3-07: nothing the page holds is ever written to the tray; only the injected cookies are compared.
        var h = await Started();
        h.Jar.PageSets("R", "refresh_token", "/api/auth/token");
        h.Jar.PageSets("1", "family_ui");
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(h.Sync.SyncAsync()));
        Assert.Equal("A", Assert.Single(h.Tray.Cookies).Value);
    }

    [Fact]
    public async Task TrayRotation_DropsThePageSession_AndNothingIsPushedIntoThePage()
    {
        var h = await Started();
        h.Tray.Rotate(Token("B"));
        Assert.False(h.Sync.IsActive);
        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(h.Sync.SyncAsync()));
        Assert.Empty(h.Jar.Cookies);
        Assert.Equal("B", h.Tray.Value());

        var reopen = await h.Open();
        Assert.True(reopen.Started);
        Assert.Equal("B", Assert.Single(h.Jar.Cookies).Value);
    }

    // ---- R3-01: an open waiting in the queue never takes a newer session ----

    [Fact]
    public async Task QueuedOpen_BehindAPausedRead_IsAbandoned_WhenANewSignInIsCommitted()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var timer = h.Sync.SyncAsync();            // reading page A, paused
        var reopen = h.Open();                     // queued, for session A
        h.Tray.CommitSignIn(Token("B"));           // new sign-in committed
        h.Jar.Release();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(timer));
        var begin = await reopen;
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.Stale, begin.Outcome.Kind);
        Assert.Empty(h.Jar.Cookies);               // neither A nor B
        Assert.False(h.Sync.IsActive);

        Assert.True((await h.Open()).Started);     // a new, explicit open for B
        Assert.Equal("B", Assert.Single(h.Jar.Cookies).Value);
    }

    [Fact]
    public async Task QueuedOpen_IsAbandoned_WhenTheServerSwitchesToAnotherPortOfTheSameHost()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var timer = h.Sync.SyncAsync();
        var reopen = h.Open();
        h.Tray.SwitchServer(new Uri("https://hub.mikanhub.local:8443/"));
        h.Tray.CommitSignIn(new StoredCookie("access_token", "B", "hub.mikanhub.local", "/", Now.AddDays(30), false, true));
        h.Jar.Release();
        await timer;

        var begin = await reopen;
        Assert.False(begin.Started);
        Assert.Empty(h.Jar.Cookies);
    }

    [Fact]
    public async Task Open_ForAnotherOriginThanTheTraysServer_IsAbandoned()
    {
        var h = new Harness();
        var begin = await h.Sync.BeginAsync(new Uri("https://hub.mikanhub.local:8443/"), h.Tray.Read());
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.Stale, begin.Outcome.Kind);
        Assert.Empty(h.Jar.Cookies);
    }

    // ---- R3-02: nothing reopens during a tray sign-out ----

    [Fact]
    public async Task DuringTraySignOut_AnOpen_GetsNoSession_AndAnEarlierOpenIsAbandoned()
    {
        var h = await Started();
        var requestedBefore = h.Tray.Read();
        h.Tray.BeginSignOut();                     // before the remote revoke
        Assert.False(h.Sync.IsActive);
        var reset = h.Sync.ResetAsync();
        var early = h.Sync.BeginAsync(Origin, requestedBefore);
        var during = h.Sync.BeginAsync(Origin, h.Tray.Read());
        await reset;

        var earlyResult = await early;
        Assert.False(earlyResult.Started);
        Assert.Equal(WebShellSyncOutcomeKind.Stale, earlyResult.Outcome.Kind);
        var duringResult = await during;
        Assert.False(duringResult.Started);
        Assert.Equal(WebShellSyncOutcomeKind.NoTraySession, duringResult.Outcome.Kind);
        Assert.Empty(h.Jar.Cookies);
        Assert.False(h.Sync.IsActive);
    }

    // ---- R3-03: a delayed read never revives a page that signed out ----

    [Fact]
    public async Task DelayedRead_PageSignsOut_TrayRotates_IsASignOut_AndThePageStaysEmpty()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var first = h.Sync.SyncAsync();            // has read A, paused
        h.Jar.PageSignsOut();
        h.Tray.Rotate(Token("B"));                 // same sign-in, new value
        var reopen = h.Open();                     // queued reopen for B
        h.Jar.Release();

        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(first));
        Assert.Empty(h.Jar.Cookies);               // B was never pushed into the empty page
        Assert.Empty(h.Tray.Cookies);              // the rotated session of the same sign-in is cleared too
        Assert.Equal(1, h.Tray.Clears);
        var begin = await reopen;
        Assert.False(begin.Started);
        Assert.Empty(h.Jar.Cookies);
        Assert.Single(h.SignedOutEvents);
    }

    [Fact]
    public async Task AbandonedOpen_StillNoticesASignOutThatHappenedAfterTheLastRead()
    {
        var h = await Started();
        var requested = h.Tray.Read();
        h.Tray.Rotate(Token("B"));
        h.Jar.PageSignsOut();
        var begin = await h.Sync.BeginAsync(Origin, requested);
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, begin.Outcome.Kind);
        Assert.Empty(h.Tray.Cookies);
    }

    // ---- R3-04 / R5-05: the exit read-back stops the page before it reads, so no later change can be missed ----

    [Fact]
    public async Task ExitRetry_AfterATimeout_CannotMissASignOut_BecauseThePageWasStoppedBeforeTheRead()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromMilliseconds(30))));
        Assert.Equal(new[] { "freeze", "read" }, h.Jar.Log.TakeLast(2));
        Assert.False(h.Jar.PageSignsOut());        // the stopped page can no longer change its login state
        var retry = h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        h.Jar.Release();

        // The paused read was the final one: it settled the page (it held the session); the retry finds nothing.
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, (await retry).Kind);
        Assert.Equal(1, h.Jar.Reads);
        Assert.Equal("A", h.Tray.Value());
        Assert.False(h.Sync.HasPendingVerification);
    }

    [Fact]
    public async Task ExitRetries_WhileOneIsQueued_JoinIt_SoAtMostOneRunsAndOneWaits()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromMilliseconds(30))));
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromMilliseconds(30))));
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromMilliseconds(30))));
        Assert.Equal(1, h.Jar.Reads);
        h.Jar.ReadError = new InvalidOperationException("read failed");   // every read fails: the page stays pending
        h.Jar.Release();
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
        // The running read, the single queued retry, and at most one more for this call (it may join the retry
        // if that has not started yet, which still reads after the call).
        Assert.InRange(h.Jar.Reads, 2, 3);
    }

    // ---- R3-05: the sign-out reaches the tray whoever triggers the clear ----

    [Fact]
    public async Task PendingClear_CompletedByAnOpen_RaisesTheSignOut_AndTheOpenReportsIt()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Tray.ClearError = new UnauthorizedAccessException("locked");
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(h.Sync.SyncAsync()));
        Assert.True(h.Sync.HasPendingTrayClear);
        Assert.Empty(h.SignedOutEvents);

        h.Tray.ClearError = null;
        var begin = await h.Open();
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, begin.Outcome.Kind);
        Assert.Single(h.SignedOutEvents);
        Assert.Empty(h.Tray.Cookies);
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(h.Sync.SyncAsync()));
        Assert.Single(h.SignedOutEvents);
    }

    [Fact]
    public async Task LateClear_AfterTheExitWaitGaveUp_StillRaisesTheSignOut()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Tray.ClearGate = new TaskCompletionSource();
        Assert.Equal(WebShellSyncOutcomeKind.TimedOut, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromMilliseconds(30))));
        // The user cancels the exit; nobody awaits the operation any more.
        h.Tray.ReleaseClear();
        await h.Sync.SyncAsync();
        Assert.Single(h.SignedOutEvents);
        Assert.Empty(h.Tray.Cookies);
    }

    // ---- R2-01 / R2-02 timings, under the new model ----

    [Fact]
    public async Task ReadDelay_SignInCommittedBeforeTheUiResets_PageSignOutDoesNotClearTheNewSession()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Jar.Gate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();
        h.Tray.CommitSignIn(Token("B"));
        Assert.False(h.Sync.IsActive);
        h.Jar.Release();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal("B", h.Tray.Value());
        Assert.Equal(0, h.Tray.Clears);
        Assert.Empty(h.SignedOutEvents);
    }

    [Fact]
    public async Task SignInCommit_BetweenDecisionAndClear_TheConditionalClearIsRejected()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Tray.ClearGate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();
        h.Tray.CommitSignIn(Token("B"));
        h.Tray.ReleaseClear();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal("B", h.Tray.Value());
        Assert.Equal(0, h.Tray.Clears);
        Assert.Empty(h.SignedOutEvents);
    }

    [Fact]
    public async Task Reopen_JoiningAReadThatSawTheOldCookie_DoesNotRestoreItAfterAPageSignOut()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var timer = h.Sync.SyncAsync();
        h.Jar.PageSignsOut();
        var reopen = h.Open();
        h.Jar.Release();

        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(timer));
        var begin = await reopen;
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, begin.Outcome.Kind);
        Assert.Null(h.Jar.Value());
        Assert.Empty(h.Tray.Cookies);
    }

    [Fact]
    public async Task Reopen_WhileTheTrayResetsAndSignsInAgain_TheOldOpenDoesNotActivate()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var reopen = h.Open();
        h.Tray.CommitSignIn(Token("B"));
        var reset = h.Sync.ResetAsync();
        h.Jar.Release();

        var begin = await reopen;
        Assert.False(begin.Started);
        await reset;
        Assert.False(h.Sync.IsActive);
        Assert.Empty(h.Jar.Cookies);
        Assert.True((await h.Open()).Started);
        Assert.Equal("B", Assert.Single(h.Jar.Cookies).Value);
    }

    [Fact]
    public async Task Reopen_WhenTheReadFails_StopsAndLeavesThePageAsItIs()
    {
        var h = await Started();
        var clearsBefore = h.Jar.DeleteAllCalls;
        h.Jar.ReadError = new InvalidOperationException("read failed");
        var begin = await h.Open();
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, begin.Outcome.Kind);
        Assert.Equal("A", h.Jar.Value());
        Assert.Equal(clearsBefore, h.Jar.DeleteAllCalls);
    }

    [Fact]
    public async Task SignOutClear_DuringARead_DiscardsTheResult_AndTheResetClearsThePage()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();
        h.Tray.CommitSignOut();
        var reset = h.Sync.ResetAsync();
        h.Jar.Release();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        await reset;
        Assert.Empty(h.Jar.Cookies);
        Assert.False(h.Sync.IsActive);
        Assert.Equal(0, h.Tray.Clears);
    }

    // ---- pending clears ----

    [Fact]
    public async Task FailedTrayClear_StaysPending_AndARetryReallyClears()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Tray.ClearError = new UnauthorizedAccessException("locked");
        var first = await h.Sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, first.Kind);
        Assert.True(first.BlocksExit);
        Assert.Equal("A", h.Tray.Value());
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));

        h.Tray.ClearError = null;
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Equal(1, h.Tray.Clears);
        Assert.False(h.Sync.HasPendingTrayClear);
    }

    [Fact]
    public async Task PendingTrayClear_IsDropped_WhenAnotherSessionWasCommitted()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Tray.ClearError = new UnauthorizedAccessException("locked");
        Assert.Equal(WebShellSyncOutcomeKind.TrayClearFailed, await Kind(h.Sync.SyncAsync()));
        h.Tray.ClearError = null;
        h.Tray.CommitSignIn(Token("B"));
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(h.Sync.SyncAsync()));
        Assert.Equal("B", h.Tray.Value());
        Assert.False(h.Sync.HasPendingTrayClear);
    }

    [Fact]
    public async Task FailedPageClear_StaysPending_AndIsRetried()
    {
        var h = await Started();
        h.Tray.CommitSignOut();
        h.Jar.DeleteAllError = new InvalidOperationException("busy");
        Assert.Equal(WebShellSyncOutcomeKind.PageUpdateFailed, await Kind(h.Sync.ResetAsync()));
        Assert.True(h.Sync.HasPendingPageClear);
        h.Jar.DeleteAllError = null;
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(h.Sync.SyncAsync()));
        Assert.Empty(h.Jar.Cookies);
    }

    [Fact]
    public async Task FailedInjection_LeavesNoPartialSession()
    {
        var h = new Harness(Token("A"), Token("R", "refresh_token"));
        h.Jar.SetError = new InvalidOperationException("page gone");
        var begin = await h.Open();
        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.PageUpdateFailed, begin.Outcome.Kind);
        Assert.False(h.Sync.IsActive);
    }

    // ---- R4-01: a page is stopped before its final read; an unverified page keeps everything closed ----

    [Fact]
    public async Task RetiringAPage_StopsItBeforeTheFinalRead_SoALaterSignOutCannotSlipIn()
    {
        var h = await Started();
        h.Tray.Rotate(Token("A2"));
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.Gate = new TaskCompletionSource();
        var reopen = h.Open();                     // retiring: stopped, then reading (paused)

        Assert.Equal(new[] { "freeze", "read" }, h.Jar.Log);
        Assert.False(h.Jar.PageSignsOut());        // the stopped page can no longer sign out
        h.Jar.Release();

        var begin = await reopen;
        Assert.True(begin.Started);
        Assert.Equal("A2", Assert.Single(h.Jar.Cookies).Value);
        Assert.Equal(0, h.Tray.Clears);
    }

    [Fact]
    public async Task RetiringAPage_ThatSignedOutBeforeTheStop_IsASignOut_AndNothingIsInjected()
    {
        var h = await Started();
        h.Tray.Rotate(Token("A2"));
        h.Jar.PageSignsOut();
        var begin = await h.Open();

        Assert.False(begin.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, begin.Outcome.Kind);
        Assert.Empty(h.Jar.Cookies);
        Assert.Empty(h.Tray.Cookies);
    }

    [Fact]
    public async Task FailedStop_OpensNothing_AndTheNextOpenStopsTheRealPageFirst()
    {
        var h = await Started();
        h.Tray.Rotate(Token("A2"));
        h.Jar.FreezeError = new TimeoutException("page did not stop");
        var first = await h.Open();
        Assert.False(first.Started);
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, first.Outcome.Kind);
        Assert.Equal("A", h.Jar.Value());          // nothing injected
        Assert.False(h.Jar.Frozen);

        h.Jar.PageSignsOut();                      // the page was still running and signs out
        h.Jar.FreezeError = null;
        var second = await h.Open();
        Assert.False(second.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, second.Outcome.Kind);
        Assert.Empty(h.Tray.Cookies);
    }

    [Fact]
    public async Task FailedFinalRead_KeepsThePagePending_BlocksExit_AndIsReadAgain()
    {
        var h = await Started();
        h.Tray.Rotate(Token("A2"));
        h.Jar.ReadError = new InvalidOperationException("read failed");
        var first = await h.Open();
        Assert.False(first.Started);
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, first.Outcome.Kind);
        Assert.True(h.Sync.HasPendingVerification);
        Assert.False(h.Sync.IsActive);
        var final = await h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, final.Kind);
        Assert.True(final.BlocksExit);
        Assert.Equal("A", h.Jar.Value());

        h.Jar.ReadError = null;
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(h.Sync.SyncAsync()));   // held it; now retired
        Assert.False(h.Sync.HasPendingVerification);
        var reopen = await h.Open();
        Assert.True(reopen.Started);
        Assert.Equal("A2", Assert.Single(h.Jar.Cookies).Value);
    }

    // ---- R4-03: verified renewal written back; another user never adopted ----

    [Fact]
    public async Task PageRenewal_OfTheSameUser_IsWrittenBack_AndThePageStaysActive()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");

        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Equal("A2", h.Tray.Value());
        Assert.True(h.Sync.IsActive);
        Assert.Equal(2, h.Tray.Identifies);        // the old and the new cookie were both asked about
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(h.Sync.SyncAsync()));
    }

    [Fact]
    public async Task ExpiryOnlyRenewal_IsWrittenBack_WithoutAnIdentityCheck()
    {
        var h = await Started();
        h.Jar.PageSets("A", expires: Now.AddDays(60));

        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Equal(0, h.Tray.Identifies);
        Assert.Equal(Now.AddDays(60), h.Tray.Cookies.Single().ExpiresUtc);
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, await Kind(h.Sync.SyncAsync()));
    }

    [Fact]
    public async Task AnotherUsersCookie_IsNeverAdopted_ItIsASignOut()
    {
        var h = await Started();
        h.Tray.Users["B"] = "u-other";
        h.Jar.PageSets("B");

        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Empty(h.Tray.Cookies);
        Assert.Equal(0, h.Tray.Renews);
        Assert.Empty(h.Jar.Cookies);
    }

    [Fact]
    public async Task RenewalThatCannotBeConfirmed_ChangesNothing_AndIsRetried()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyError = new HttpRequestException("offline");

        var outcome = await h.Sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.RenewalUnconfirmed, outcome.Kind);
        Assert.True(outcome.NeedsUserAttention);
        Assert.Equal("A", h.Tray.Value());
        Assert.Equal("A2", h.Jar.Value());          // kept (stopped) to be asked about again
        Assert.Equal(0, h.Tray.Clears);
        Assert.False(h.Sync.IsActive);

        h.Tray.IdentifyError = null;
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Equal("A2", h.Tray.Value());
    }

    [Fact]
    public async Task DowngradedCookie_IsASignOut_WithoutAnyIdentityCheck()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2", httpOnly: false);

        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Equal(0, h.Tray.Identifies);
        Assert.Empty(h.Tray.Cookies);
    }

    [Fact]
    public async Task SignInCommittedDuringTheIdentityCheck_TheRenewalIsNotWritten()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyGate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();

        h.Tray.CommitSignIn(Token("B"));
        h.Tray.ReleaseIdentify();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal("B", h.Tray.Value());
        Assert.Equal(0, h.Tray.Renews);
        Assert.Empty(h.Jar.Cookies);
    }

    [Fact]
    public async Task PageSignsOutDuringTheIdentityCheck_TheFinalReadSeesIt_AndNothingIsWritten()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyGate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();

        h.Jar.PageSignsOut();
        h.Tray.ReleaseIdentify();

        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(readBack));
        Assert.Equal(0, h.Tray.Renews);
        Assert.Empty(h.Tray.Cookies);
    }

    [Fact]
    public async Task FailedRenewalWrite_IsReported_BlocksExit_AndIsRetried()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.RenewError = new IOException("disk full");

        var outcome = await h.Sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.WriteFailed, outcome.Kind);
        Assert.True(outcome.BlocksExit);
        Assert.Equal("A", h.Tray.Value());

        h.Tray.RenewError = null;
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h.Sync.SyncAsync()));
        Assert.Equal("A2", h.Tray.Value());
    }

    // ---- queue ----

    [Fact]
    public async Task Callers_JoinAQueuedReadBack_ButNeverOneThatAlreadyRead()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var running = h.Sync.SyncAsync();
        var queued1 = h.Sync.SyncAsync();
        var queued2 = h.Sync.SyncAsync();
        Assert.NotSame(running, queued1);
        Assert.Same(queued1, queued2);
        h.Jar.Release();
        await Task.WhenAll(running, queued1);
        Assert.Equal(2, h.Jar.Reads);
    }

    [Fact]
    public async Task SlowTrayClear_DoesNotBlockTheCaller_AndLaterOperationsWaitInTheQueue()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        h.Tray.ClearGate = new TaskCompletionSource();
        var first = h.Sync.SyncAsync();
        var next = h.Sync.SyncAsync();
        Assert.False(first.IsCompleted);
        Assert.False(next.IsCompleted);
        Assert.Equal(1, h.Jar.Reads);
        h.Tray.ReleaseClear();
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(first));
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, await Kind(next));
    }

    // ---- R5-01: the identity check is bound to the page session's sign-in and server ----

    private static readonly Uri OtherServer = new("https://other.mikanhub.local/");

    [Fact]
    public async Task ServerSwitchDuringTheCheckOfALiveRenewal_AbandonsIt_AndAsksNoFurtherQuestion()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyGate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();
        Assert.Equal(1, h.Tray.Identifies);        // the first question (the agreed cookie) is on its way

        h.Tray.SwitchServer(OtherServer);
        h.Tray.ReleaseIdentify();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal(1, h.Tray.Identifies);        // the renewed cookie was never sent anywhere
        Assert.Equal(0, h.Tray.IdentifyRefused);   // nor even handed to the client
        Assert.All(h.Tray.IdentifyServers, s => Assert.Equal(Origin, s));
        Assert.Equal(0, h.Tray.Renews);
        Assert.False(h.Sync.IsActive);
    }

    [Fact]
    public async Task ServerSwitchDuringTheCheckOfARetiringPage_AbandonsIt_AndAsksNoFurtherQuestion()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyGate = new TaskCompletionSource();
        var final = h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));   // stops the page, reads it, asks
        Assert.Equal(1, h.Tray.Identifies);

        h.Tray.SwitchServer(OtherServer);
        h.Tray.ReleaseIdentify();

        var outcome = await final;
        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, outcome.Kind);
        Assert.False(outcome.BlocksExit);          // the page's sign-in is gone; nothing of it can reach the tray
        Assert.Equal(1, h.Tray.Identifies);
        Assert.All(h.Tray.IdentifyServers, s => Assert.Equal(Origin, s));
        Assert.Equal(0, h.Tray.Renews);
        Assert.False(h.Sync.HasPendingVerification);
    }

    [Fact]
    public async Task ServerSwitchOnAnotherThread_RightBeforeTheQuestionIsSent_SendsNothing()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        // Between the synchronizer's check and the client's send: the question carries the page session's sign-in
        // and server, so the client refuses it instead of sending the page's cookie to the new server.
        h.Tray.BeforeNextIdentify = () => h.Tray.SwitchServer(OtherServer);

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(h.Sync.SyncAsync()));
        Assert.Equal(1, h.Tray.IdentifyRefused);
        Assert.Equal(0, h.Tray.Identifies);
        Assert.Equal(0, h.Tray.Renews);
    }

    [Fact]
    public async Task SignInCommittedDuringTheCheck_OnTheSameServer_AbandonsIt_AndAsksNoFurtherQuestion()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyGate = new TaskCompletionSource();
        var readBack = h.Sync.SyncAsync();

        h.Tray.CommitSignIn(Token("B"));
        h.Tray.ReleaseIdentify();

        Assert.Equal(WebShellSyncOutcomeKind.TraySessionEnded, await Kind(readBack));
        Assert.Equal(1, h.Tray.Identifies);
        Assert.Equal("B", h.Tray.Value());
        Assert.Equal(0, h.Tray.Renews);
    }

    // ---- R5-04: a renewal that cannot be confirmed puts the page on hold ----

    [Fact]
    public async Task UnconfirmedRenewal_StopsThePage_IsNeverActive_AndBlocksExit_UntilItIsConfirmed()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyError = new HttpRequestException("offline");

        var outcome = await h.Sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.RenewalUnconfirmed, outcome.Kind);
        Assert.True(outcome.BlocksExit);
        Assert.True(h.Jar.Frozen);                 // stopped: blank, and it can no longer act
        Assert.False(h.Sync.IsActive);             // never shown or reused as it is
        Assert.True(h.Sync.HasPendingVerification);
        Assert.Equal("A", h.Tray.Value());
        Assert.Equal(0, h.Tray.Clears);

        var exit = await h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.RenewalUnconfirmed, exit.Kind);
        Assert.True(exit.BlocksExit);              // exit asks the user instead of going ahead
        Assert.Equal("A", h.Tray.Value());

        h.Tray.IdentifyError = null;               // "重试"
        var retry = await h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, retry.Kind);
        Assert.False(retry.BlocksExit);
        Assert.Equal("A2", h.Tray.Value());
        Assert.False(h.Sync.HasPendingVerification);
    }

    [Fact]
    public async Task UnconfirmedRenewal_ExitCancelled_ReopeningConfirmsIt_AndShowsTheRenewedSession()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyError = new HttpRequestException("offline");
        Assert.True((await h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))).BlocksExit);   // "取消退出"

        var still = await h.Open();                // still offline: nothing is shown
        Assert.False(still.Started);
        Assert.Equal(WebShellSyncOutcomeKind.RenewalUnconfirmed, still.Outcome.Kind);
        Assert.False(h.Sync.IsActive);

        h.Tray.IdentifyError = null;
        var reopen = await h.Open();
        Assert.True(reopen.Started, reopen.Outcome.ToString());
        Assert.True(h.Sync.IsActive);
        Assert.Equal("A2", h.Tray.Value());
        Assert.Equal("A2", Assert.Single(h.Jar.Cookies).Value);
    }

    [Fact]
    public async Task UnconfirmedPage_ThatTurnsOutToBeAnotherUser_IsASignOut_WhenAskedAgain()
    {
        var h = await Started();
        h.Tray.Users["B"] = "u-other";
        h.Jar.PageSets("B");
        h.Tray.IdentifyError = new HttpRequestException("offline");
        Assert.Equal(WebShellSyncOutcomeKind.RenewalUnconfirmed, await Kind(h.Sync.SyncAsync()));
        Assert.False(h.Sync.IsActive);
        Assert.Equal("A", h.Tray.Value());

        h.Tray.IdentifyError = null;
        var reopen = await h.Open();
        Assert.False(reopen.Started);
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, reopen.Outcome.Kind);
        Assert.Empty(h.Tray.Cookies);
        Assert.Equal(0, h.Tray.Renews);
    }

    [Fact]
    public async Task UnconfirmedRenewal_WhoseStopFails_IsStillNeverActive_AndStoppedByTheNextOperation()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        h.Tray.IdentifyError = new HttpRequestException("offline");
        h.Jar.FreezeError = new TimeoutException("page did not stop");

        var outcome = await h.Sync.SyncAsync();
        Assert.Equal(WebShellSyncOutcomeKind.RenewalUnconfirmed, outcome.Kind);
        Assert.Contains("未能停止", outcome.Detail);
        Assert.False(h.Jar.Frozen);
        Assert.False(h.Sync.IsActive);

        h.Jar.FreezeError = null;
        h.Tray.IdentifyError = null;
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
        Assert.Equal(new[] { "freeze", "read" }, h.Jar.Log.Where(e => e == "freeze" || e == "read").TakeLast(2));
        Assert.Equal("A2", h.Tray.Value());
    }

    // ---- R5-05: the exit read-back stops the page first, then reads and settles it ----

    [Fact]
    public async Task ExitReadBack_StopsThePageBeforeReading_SoASignOutAfterTheReadCannotBeMissed()
    {
        var h = await Started();
        h.Jar.Gate = new TaskCompletionSource();
        var final = h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(new[] { "freeze", "read" }, h.Jar.Log.TakeLast(2));   // the read has its snapshot (paused)
        Assert.False(h.Jar.PageSignsOut());        // the stopped page cannot sign out any more
        h.Jar.Release();

        var outcome = await final;
        Assert.Equal(WebShellSyncOutcomeKind.NoChange, outcome.Kind);
        Assert.False(outcome.BlocksExit);
        Assert.Equal("A", h.Tray.Value());         // correct: the page held the session when it stopped
    }

    [Fact]
    public async Task ExitReadBack_OfAPageThatSignedOutBeforeTheStop_ClearsTheTray()
    {
        var h = await Started();
        h.Jar.PageSignsOut();
        var outcome = await h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, outcome.Kind);
        Assert.False(outcome.BlocksExit);
        Assert.Empty(h.Tray.Cookies);
        Assert.Single(h.SignedOutEvents);
    }

    [Fact]
    public async Task ExitReadBack_WritesAVerifiedRenewal_AndAnExpiryExtension()
    {
        var h = await Started();
        h.Tray.Users["A2"] = "u-owner";
        h.Jar.PageSets("A2");
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
        Assert.Equal("A2", h.Tray.Value());

        var h2 = await Started();
        h2.Jar.PageSets("A", expires: Now.AddDays(60));
        Assert.Equal(WebShellSyncOutcomeKind.RenewedInWeb, await Kind(h2.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
        Assert.Equal(0, h2.Tray.Identifies);
        Assert.Equal(Now.AddDays(60), h2.Tray.Cookies.Single().ExpiresUtc);
    }

    [Fact]
    public async Task ExitReadBack_WhoseStopFails_BlocksExit_AndTheRetryStillSeesTheSignOut()
    {
        var h = await Started();
        h.Jar.FreezeError = new TimeoutException("page did not stop");
        var first = await h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebShellSyncOutcomeKind.ReadFailed, first.Kind);
        Assert.True(first.BlocksExit);
        Assert.Equal(0, h.Jar.Reads);              // no read of a page that did not stop is taken as final

        Assert.True(h.Jar.PageSignsOut());         // it was still running
        h.Jar.FreezeError = null;
        Assert.Equal(WebShellSyncOutcomeKind.SignedOutInWeb, await Kind(h.Sync.FinalSyncAsync(TimeSpan.FromSeconds(5))));
        Assert.Empty(h.Tray.Cookies);
    }
}
