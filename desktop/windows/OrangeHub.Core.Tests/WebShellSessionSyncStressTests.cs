using OrangeHub.Core.Http;
using OrangeHub.Core.Shell;
using Xunit;
using static OrangeHub.Core.Tests.WebShellSessionSyncTests;

namespace OrangeHub.Core.Tests;

/// <summary>
/// Random interleavings of opens, read-backs, resets and exit read-backs with tray commits (sign-in, start of a
/// sign-out, sign-out, rotation), page actions (sign-out, sign-in as someone else, renewal of the same user, expiry
/// extension) and paused or failing page reads, page stops, identity checks and tray clears. Every continuation
/// runs on one pumped thread like the app's UI thread, so each seed replays exactly. After every step and at the
/// end the invariants hold; see <see cref="Model.CheckSafety"/> and <see cref="RunSeed"/>.
/// </summary>
public sealed class WebShellSessionSyncStressTests
{
    private const int Seeds = 20000;
    private const int Steps = 40;

    /// <summary>A single-threaded synchronization context the test pumps by hand.</summary>
    private sealed class PumpContext : SynchronizationContext
    {
        private readonly Queue<(SendOrPostCallback Callback, object? State)> _queue = new();

        public override void Post(SendOrPostCallback d, object? state)
        {
            lock (_queue)
            {
                _queue.Enqueue((d, state));
            }
        }

        public override void Send(SendOrPostCallback d, object? state) => d(state);

        public void RunPending(int limit = 100_000)
        {
            for (var i = 0; i < limit; i++)
            {
                (SendOrPostCallback Callback, object? State) next;
                lock (_queue)
                {
                    if (_queue.Count == 0)
                    {
                        return;
                    }

                    next = _queue.Dequeue();
                }

                next.Callback(next.State);
            }

            throw new InvalidOperationException("the pump did not become idle");
        }
    }

    private sealed class Model
    {
        public readonly FakeJar Jar = new();
        public readonly FakeTray Tray = new();
        public readonly WebShellSessionSync Sync;
        public readonly Dictionary<string, (string Account, long Epoch)> Issued = new();
        public readonly Dictionary<long, string> EpochAccount = new();
        public readonly HashSet<string> LeftTokens = new();
        public readonly HashSet<long> LeftEpochs = new();
        public readonly HashSet<string> PageOriginated = new();

        /// <summary>The page changed its own cookies since the last injection (not read back yet, at least once).</summary>
        public bool PageActed;
        public readonly List<string> Violations = new();
        public readonly List<Task> Pending = new();
        public int Accounts;
        public int Tokens;

        public Model()
        {
            Tray.Users.Clear();
            Sync = new WebShellSessionSync(Jar, Tray, () => Now);
            SignIn();
            Jar.OnSet = cookie =>
            {
                // Only the tray's current session is ever injected, and never a sign-in the page has left.
                var tray = Tray.Read();
                if (!tray.Cookies.Any(c => c.Name == cookie.Name && c.Value == cookie.Value))
                {
                    Violations.Add($"injected {cookie.Value}, tray session {string.Join(", ", tray.Cookies.Select(c => c.Value))}");
                }

                if (LeftEpochs.Contains(tray.Epoch))
                {
                    Violations.Add($"injected {cookie.Value} of sign-in {tray.Epoch}, which the page had left");
                }

                PageOriginated.Clear();
                PageActed = false;
            };
        }

        public void SignIn()
        {
            var account = $"acct{++Accounts}";
            var token = $"{account}-t{++Tokens}";
            Tray.CommitSignIn(Token(token));
            Register(token, account, Tray.Epoch);
            EpochAccount[Tray.Epoch] = account;
        }

        private void Register(string token, string account, long epoch)
        {
            Issued[token] = (account, epoch);
            Tray.Users[token] = account;
        }

        public void Rotate()
        {
            if (Tray.Value() is not { } current || !Issued.TryGetValue(current, out var info))
            {
                return;
            }

            var token = $"{info.Account}-t{++Tokens}";
            Tray.Rotate(Token(token));
            Register(token, info.Account, Tray.Epoch);
        }

        /// <summary>The page signs out, or signs in as someone else: recorded when the page really could.</summary>
        public void PageLeaves(bool signInElsewhere)
        {
            var held = Jar.Value();
            var intruder = $"intruder-t{++Tokens}";
            var applied = signInElsewhere ? Jar.PageSets(intruder) : Jar.PageSignsOut();
            PageActed |= applied;
            if (applied && signInElsewhere)
            {
                PageOriginated.Add(intruder);
            }

            if (!applied || held is null)
            {
                return;
            }

            if (Issued.TryGetValue(held, out var info))
            {
                LeftTokens.Add(held);
                if (Sync.PageEpoch == info.Epoch && info.Epoch == Tray.Epoch)
                {
                    LeftEpochs.Add(info.Epoch);
                }
            }
        }

        /// <summary>The page renews the session of the user it holds (a new value, or a later expiry).</summary>
        public void PageRenews(bool onlyExpiry)
        {
            if (Jar.Value() is not { } held || !Issued.TryGetValue(held, out var info))
            {
                return;
            }

            if (onlyExpiry)
            {
                PageActed |= Jar.PageSets(held, expires: Now.AddDays(40 + Tokens++));
                return;
            }

            var token = $"{info.Account}-t{++Tokens}";
            if (Jar.PageSets(token))
            {
                PageActed = true;
                Register(token, info.Account, info.Epoch);
                PageOriginated.Add(token);
            }
        }

        public void CheckSafety(int seed, int step)
        {
            var where = $"seed {seed} step {step}";
            Assert.True(Violations.Count == 0, $"{where}: {string.Join("; ", Violations)}");

            var pageTokens = Jar.Cookies.Where(c => c.Name == "access_token").Select(c => c.Value).ToList();
            var issued = pageTokens.Where(Issued.ContainsKey).ToList();
            Assert.True(issued.Select(t => Issued[t].Account).Distinct().Count() <= 1, $"{where}: two accounts in the page: {string.Join(", ", issued)}");
            Assert.True(!pageTokens.Any(LeftTokens.Contains), $"{where}: a signed-out session came back: {string.Join(", ", pageTokens)}");

            // An active page holds the tray's session, or something the page itself set since (not yet read back).
            if (Sync.IsActive)
            {
                Assert.True(PageActed ? pageTokens.All(t => t == Tray.Value() || PageOriginated.Contains(t)) : pageTokens.SequenceEqual(new[] { Tray.Value() }),
                    $"{where}: active page holds {string.Join(", ", pageTokens)}, tray {Tray.Value()}");
            }

            // The tray only ever holds the signed-in account's own tokens, and is only cleared for a sign-in the
            // page actually left.
            var published = Tray.Read();
            if (published.Cookies.FirstOrDefault(c => c.Name == "access_token")?.Value is { } trayToken)
            {
                Assert.True(Issued.TryGetValue(trayToken, out var info) && EpochAccount.TryGetValue(published.Epoch, out var account) && info.Account == account,
                    $"{where}: the tray holds {trayToken}, not a token of its signed-in account");
            }

            Assert.True(Tray.ClearedEpochs.All(LeftEpochs.Contains),
                $"{where}: cleared sign-ins {string.Join(", ", Tray.ClearedEpochs)} the page never left ({string.Join(", ", LeftEpochs)})");
        }
    }

    /// <summary>Seeds that failed the invariants in review R4 (with the previous model); kept as fixed regressions.</summary>
    [Theory]
    [InlineData(4692)]
    [InlineData(5010)]
    [InlineData(6183)]
    [InlineData(8441)]
    [InlineData(313)]
    [InlineData(10717)]
    public void ReviewedSeeds_KeepTheInvariants(int seed) => WithPump(pump => RunSeed(seed, pump));

    [Fact]
    public void RandomInterleavings_KeepTheInvariants() => WithPump(pump =>
    {
        for (var seed = 0; seed < Seeds; seed++)
        {
            RunSeed(seed, pump);
        }
    });

    private static void WithPump(Action<PumpContext> run)
    {
        var previous = SynchronizationContext.Current;
        var pump = new PumpContext();
        SynchronizationContext.SetSynchronizationContext(pump);
        try
        {
            run(pump);
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }
    }

    private static void RunSeed(int seed, PumpContext pump)
    {
        var rnd = new Random(seed);
        var m = new Model();
        for (var step = 0; step < Steps; step++)
        {
            switch (rnd.Next(22))
            {
                case 0:
                case 1:
                    m.Pending.Add(Open(m, seed, step));
                    break;
                case 2:
                case 3:
                    m.Pending.Add(m.Sync.SyncAsync());
                    break;
                case 4:
                    m.Pending.Add(m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10)));
                    break;
                case 5:
                    m.SignIn();
                    m.Pending.Add(m.Sync.ResetAsync());
                    break;
                case 6:
                    m.Tray.BeginSignOut();
                    m.Pending.Add(m.Sync.ResetAsync());
                    break;
                case 7:
                    m.Tray.CommitSignOut();
                    m.Pending.Add(m.Sync.ResetAsync());
                    break;
                case 8:
                    m.Rotate();
                    break;
                case 9:
                    m.PageLeaves(signInElsewhere: false);
                    break;
                case 10:
                    m.PageLeaves(signInElsewhere: true);
                    break;
                case 11:
                    m.PageRenews(onlyExpiry: false);
                    break;
                case 12:
                    m.PageRenews(onlyExpiry: true);
                    break;
                case 13:
                    if (m.Jar.Gate is null) m.Jar.Gate = new TaskCompletionSource();
                    else m.Jar.Release();
                    break;
                case 14:
                    if (m.Tray.ClearGate is null) m.Tray.ClearGate = new TaskCompletionSource();
                    else m.Tray.ReleaseClear();
                    break;
                case 15:
                    m.Tray.ClearError = m.Tray.ClearError is null ? new UnauthorizedAccessException("locked") : null;
                    break;
                case 16:
                    if (m.Tray.IdentifyGate is null) m.Tray.IdentifyGate = new TaskCompletionSource();
                    else m.Tray.ReleaseIdentify();
                    break;
                case 17:
                    if (m.Jar.FreezeGate is null) m.Jar.FreezeGate = new TaskCompletionSource();
                    else { var g = m.Jar.FreezeGate; m.Jar.FreezeGate = null; g.TrySetResult(); }
                    break;
                case 18:
                    m.Tray.IdentifyError = m.Tray.IdentifyError is null ? new HttpRequestException("offline") : null;
                    break;
                case 19:
                    m.Pending.Add(m.Sync.SyncAsync());
                    break;
                case 20:
                    m.Jar.ReadError = m.Jar.ReadError is null ? new InvalidOperationException("read failed") : null;
                    break;
                case 21:
                    m.Jar.FreezeError = m.Jar.FreezeError is null ? new TimeoutException("page did not stop") : null;
                    break;
            }

            pump.RunPending();
            m.CheckSafety(seed, step);
        }

        // Let everything finish, then two exit read-backs settle pending work.
        m.Tray.ClearError = null;
        m.Tray.IdentifyError = null;
        m.Jar.ReadError = null;
        m.Jar.FreezeError = null;
        m.Jar.Release();
        m.Tray.ReleaseClear();
        m.Tray.ReleaseIdentify();
        if (m.Jar.FreezeGate is { } freeze) { m.Jar.FreezeGate = null; freeze.TrySetResult(); }
        pump.RunPending();
        var final1 = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        pump.RunPending();
        var final2 = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        pump.RunPending();

        var where = $"seed {seed}";
        Assert.True(m.Pending.All(t => t.IsCompleted), $"{where}: an operation never finished");
        Assert.True(m.Pending.All(t => !t.IsFaulted && !t.IsCanceled), $"{where}: an operation threw or was cancelled");
        Assert.True(final1.IsCompletedSuccessfully && final2.IsCompletedSuccessfully, $"{where}: the exit read-back did not complete");
        Assert.False(final2.Result.BlocksExit, $"{where}: the exit read-back still blocks: {final2.Result}");
        Assert.False(final2.Result.NeedsUserAttention, $"{where}: the exit read-back still reports {final2.Result}");
        m.CheckSafety(seed, Steps);

        // A sign-in the page left never survives: it was cleared or superseded. Nothing is left pending.
        Assert.True(!m.LeftEpochs.Contains(m.Tray.Epoch), $"{where}: the tray still stands on sign-in {m.Tray.Epoch}, which the page left");
        Assert.False(m.Sync.HasPendingTrayClear, $"{where}: a tray clear is still pending");
        Assert.False(m.Sync.HasPendingVerification, $"{where}: a retired page was never read");

        // Settled and active: the page holds exactly the tray's current session.
        if (m.Sync.IsActive)
        {
            Assert.Equal(m.Tray.Value(), m.Jar.Value());
        }
    }

    /// <summary>
    /// An open; when it reports success the page holds the tray's current session at that moment, or a value the
    /// page itself set after the open read it (a live page can act at any time; the next read-back decides).
    /// </summary>
    private static Task Open(Model m, int seed, int step)
    {
        var requested = m.Tray.Read();
        var task = m.Sync.BeginAsync(Origin, requested);
        return task.ContinueWith(t =>
        {
            if (t.IsCompletedSuccessfully && t.Result.Started)
            {
                var tray = m.Tray.Read();
                var page = m.Jar.Value();
                if (m.Sync.IsActive && page != tray.Cookies.FirstOrDefault()?.Value && !m.PageActed)
                {
                    m.Violations.Add($"open of step {step} started with page {m.Jar.Value()} but tray {tray.Cookies.FirstOrDefault()?.Value}");
                }
            }

            t.GetAwaiter().GetResult();
        }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }
}
