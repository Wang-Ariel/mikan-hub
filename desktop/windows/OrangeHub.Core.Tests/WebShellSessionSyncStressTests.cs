using OrangeHub.Core.Http;
using OrangeHub.Core.Shell;
using Xunit;
using static OrangeHub.Core.Tests.WebShellSessionSyncTests;

namespace OrangeHub.Core.Tests;

/// <summary>
/// Interleavings of opens, read-backs, resets and exit read-backs with tray commits (sign-in, start of a sign-out,
/// sign-out, rotation), page actions (sign-out, sign-in as someone else, renewal of the same user, expiry extension)
/// and paused or failing page reads, page stops, identity checks and tray clears (<see cref="Act"/>): random ones
/// drawn from seeds, and recorded orders replayed step by step. Every continuation runs on one pumped thread like
/// the app's UI thread, so each run replays exactly. After every step and at the end the invariants hold; see
/// <see cref="Model.CheckSafety"/> and <see cref="Run"/>.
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

        /// <summary>The step of the page's last action.</summary>
        public int LastPageActionStep = -1;

        /// <summary>
        /// The latest step at which an operation was issued that then decided (read the page and acted on it, not
        /// ending in a failed read, write or time-out). Operations read the page after they were issued.
        /// </summary>
        public int DecidedStep = -1;

        public T Decided<T>(T result, WebShellSyncOutcomeKind kind, int step)
        {
            if (kind is not (WebShellSyncOutcomeKind.ReadFailed or WebShellSyncOutcomeKind.WriteFailed or WebShellSyncOutcomeKind.TimedOut))
            {
                DecidedStep = Math.Max(DecidedStep, step);
            }

            return result;
        }

        public Task Track(Task<WebShellSyncOutcome> task, int step) => task.ContinueWith(
            t => t.IsCompletedSuccessfully ? Decided(t.Result, t.Result.Kind, step) : t.GetAwaiter().GetResult(),
            CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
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

        /// <summary>
        /// The page signs out, or signs in as someone else — alternately an account the server knows (another
        /// family member) and a value it does not know (nobody): recorded when the page really could.
        /// </summary>
        public void PageLeaves(bool signInElsewhere, int step)
        {
            var held = Jar.Value();
            var intruder = $"intruder-t{++Tokens}";
            if (Tokens % 2 == 0)
            {
                Tray.Users[intruder] = "acct-other-family-member";
            }

            var applied = signInElsewhere ? Jar.PageSets(intruder) : Jar.PageSignsOut();
            PageActed |= applied;
            if (applied)
            {
                LastPageActionStep = step;
            }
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
        public void PageRenews(bool onlyExpiry, int step)
        {
            if (Jar.Value() is not { } held || !Issued.TryGetValue(held, out var info))
            {
                return;
            }

            if (onlyExpiry)
            {
                if (Jar.PageSets(held, expires: Now.AddDays(40 + Tokens++)))
                {
                    PageActed = true;
                    LastPageActionStep = step;
                }

                return;
            }

            var token = $"{info.Account}-t{++Tokens}";
            if (Jar.PageSets(token))
            {
                PageActed = true;
                LastPageActionStep = step;
                Register(token, info.Account, info.Epoch);
                PageOriginated.Add(token);
            }
        }

        public void CheckSafety(string name, int step)
        {
            var where = $"{name} step {step}";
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

            // Once an operation issued after the page's last action has decided, the page has been read and acted on:
            // if it is still active (shown), it holds exactly the tray's session - an unconfirmed or another user's
            // value is never left active (review R5-04).
            if (Sync.IsActive && DecidedStep > LastPageActionStep)
            {
                Assert.True(pageTokens.SequenceEqual(new[] { Tray.Value() }),
                    $"{where}: settled active page holds {string.Join(", ", pageTokens)}, tray {Tray.Value()}");
            }

            // The synchronizer never hands the client a question for a page session that is already over (R5-01).
            Assert.True(Tray.IdentifyRefused == 0, $"{where}: an identity check was asked for a page session that had ended");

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

    /// <summary>One step of an interleaving: an operation of the synchronizer, a tray commit, a page action or a fault.</summary>
    public enum Act
    {
        Open,
        Sync,
        Final,
        TraySignIn,
        TrayBeginSignOut,
        TrayCommitSignOut,
        Rotate,
        PageSignsOut,
        PageSignsInElsewhere,
        PageRenews,
        PageExtendsExpiry,
        TogglePageReadGate,
        ToggleClearGate,
        ToggleClearError,
        ToggleIdentifyGate,
        ToggleFreezeGate,
        ToggleIdentifyError,
        ToggleReadError,
        ToggleFreezeError,
    }

    /// <summary>How a random draw (0–21) maps to an action; Sync has three slots, Open two.</summary>
    private static readonly Act[] Draw =
    {
        Act.Open, Act.Open, Act.Sync, Act.Sync, Act.Final, Act.TraySignIn, Act.TrayBeginSignOut, Act.TrayCommitSignOut,
        Act.Rotate, Act.PageSignsOut, Act.PageSignsInElsewhere, Act.PageRenews, Act.PageExtendsExpiry,
        Act.TogglePageReadGate, Act.ToggleClearGate, Act.ToggleClearError, Act.ToggleIdentifyGate, Act.ToggleFreezeGate,
        Act.ToggleIdentifyError, Act.Sync, Act.ToggleReadError, Act.ToggleFreezeError,
    };

    /// <summary>The actions of a seed: 40 draws from <c>new Random(seed)</c>.</summary>
    public static IReadOnlyList<Act> ActsOfSeed(int seed)
    {
        var rnd = new Random(seed);
        return Enumerable.Range(0, Steps).Select(_ => Draw[rnd.Next(Draw.Length)]).ToList();
    }

    /// <summary>
    /// Seeds of this harness that broke the invariants while the round-4 model was being built (313: an open
    /// injected while a retirement read was pending; 10717: a page marked stopped before its stop had succeeded).
    /// A seed number only names an interleaving for one version of <see cref="Draw"/>; the orders reported by the
    /// reviews are kept as explicit action sequences below (<see cref="ReplayedOrders"/>).
    /// </summary>
    [Theory]
    [InlineData(313)]
    [InlineData(10717)]
    public void SeedsFoundDuringRound4_KeepTheInvariants(int seed) => WithPump(pump => Run(ActsOfSeed(seed), $"seed {seed}", pump));

    [Fact]
    public void RandomInterleavings_KeepTheInvariants() => WithPump(pump =>
    {
        for (var seed = 0; seed < Seeds; seed++)
        {
            Run(ActsOfSeed(seed), $"seed {seed}", pump);
        }
    });

    /// <summary>
    /// Orders that broke the invariants in earlier models, replayed step by step as explicit action sequences
    /// (review R5-07). The four "round 3" sequences are exactly what seeds 4692, 5010, 6183 and 8441 drew in the
    /// round-3 harness that review R4 extended (d6f0e98: <c>new Random(seed).Next(14)</c>, 40 steps, 14 actions:
    /// no renewals, identity checks, page stops or read and stop failures); the others are the orders described in
    /// reviews R4 and R5.
    /// </summary>
    public static IEnumerable<object[]> ReplayedOrders()
    {
        const Act O = Act.Open, S = Act.Sync, F = Act.Final, SI = Act.TraySignIn, BS = Act.TrayBeginSignOut, CS = Act.TrayCommitSignOut,
            R = Act.Rotate, PO = Act.PageSignsOut, PE = Act.PageSignsInElsewhere, RG = Act.TogglePageReadGate,
            CG = Act.ToggleClearGate, CE = Act.ToggleClearError;
        yield return new object[] { "round 3, seed 4692", new[] { CE, CS, SI, O, R, CG, S, F, BS, BS, O, R, S, CS, S, S, S, O, PO, O, S, CE, CE, S, CS, F, CE, CG, CS, RG, SI, SI, O, R, CE, O, PO, CE, RG, O } };
        yield return new object[] { "round 3, seed 5010", new[] { O, RG, PO, CG, S, RG, PO, CG, RG, PE, F, RG, PE, CE, RG, CG, CG, S, F, S, BS, CE, PO, S, PO, CG, F, CG, SI, CE, PE, O, CE, R, O, CG, O, PO, F, PO } };
        yield return new object[] { "round 3, seed 6183", new[] { CG, O, R, S, PE, CG, S, F, CG, S, BS, R, O, S, CG, BS, CE, BS, O, SI, F, PE, CE, O, PO, F, CG, PE, SI, R, RG, O, R, O, R, PE, PO, O, S, PO } };
        yield return new object[] { "round 3, seed 8441", new[] { CS, CS, CG, S, S, O, CE, S, S, CG, O, BS, SI, CE, BS, R, O, SI, S, PO, SI, PE, CS, CG, CE, R, S, RG, O, O, SI, CG, R, R, O, R, O, CG, CG, PE } };
        // R4-01: a retirement read takes its snapshot, the page signs out, the read returns (tray version unchanged).
        yield return new object[] { "R4-01 stale retirement read", new[] { O, R, RG, O, PO, RG, O } };
        // R4-01: the retirement read fails; the page must stay pending, exit must not report Skipped.
        yield return new object[] { "R4-01 failed retirement read", new[] { O, R, Act.ToggleReadError, O, F, Act.ToggleReadError, O, F } };
        // R5-01: another sign-in is committed while the renewal check is on its way.
        yield return new object[] { "R5-01 sign-in during the check", new[] { O, Act.PageRenews, Act.ToggleIdentifyGate, S, SI, Act.ToggleIdentifyGate, O } };
        // R5-04: a renewal that cannot be confirmed; the page is opened again and exit is attempted meanwhile.
        yield return new object[] { "R5-04 unconfirmed renewal", new[] { O, Act.PageRenews, Act.ToggleIdentifyError, S, O, F, S, Act.ToggleIdentifyError, O } };
        // R5-05: the exit read takes its snapshot, then the page signs out.
        yield return new object[] { "R5-05 sign-out after the exit read", new[] { O, RG, F, PO, RG } };
    }

    [Theory]
    [MemberData(nameof(ReplayedOrders))]
    public void ReplayedOrders_KeepTheInvariants(string name, Act[] acts) => WithPump(pump => Run(acts, name, pump));

    [Fact]
    public void RoundThreeOrders_AreTheOnesThatHarnessDrew()
    {
        // The recorded sequences start like their seeds' draws of the 14-action harness (a guard against typos).
        var firstActions = new[] { Act.Open, Act.Open, Act.Sync, Act.Sync, Act.Final, Act.TraySignIn, Act.TrayBeginSignOut, Act.TrayCommitSignOut,
            Act.Rotate, Act.PageSignsOut, Act.PageSignsInElsewhere, Act.TogglePageReadGate, Act.ToggleClearGate, Act.ToggleClearError };
        foreach (var row in ReplayedOrders().Take(4))
        {
            var seed = int.Parse(((string)row[0]).Split(' ').Last());
            var rnd = new Random(seed);
            Assert.Equal(Enumerable.Range(0, Steps).Select(_ => firstActions[rnd.Next(14)]), (Act[])row[1]);
        }
    }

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

    private static void Apply(Model m, Act act, int step, string where)
    {
        switch (act)
        {
            case Act.Open:
                m.Pending.Add(Open(m, step, where));
                break;
            case Act.Sync:
                m.Pending.Add(m.Track(m.Sync.SyncAsync(), step));
                break;
            case Act.Final:
                m.Pending.Add(Final(m, step, where));
                break;
            case Act.TraySignIn:
                m.SignIn();
                m.Pending.Add(m.Track(m.Sync.ResetAsync(), step));
                break;
            case Act.TrayBeginSignOut:
                m.Tray.BeginSignOut();
                m.Pending.Add(m.Track(m.Sync.ResetAsync(), step));
                break;
            case Act.TrayCommitSignOut:
                m.Tray.CommitSignOut();
                m.Pending.Add(m.Track(m.Sync.ResetAsync(), step));
                break;
            case Act.Rotate:
                m.Rotate();
                break;
            case Act.PageSignsOut:
                m.PageLeaves(signInElsewhere: false, step);
                break;
            case Act.PageSignsInElsewhere:
                m.PageLeaves(signInElsewhere: true, step);
                break;
            case Act.PageRenews:
                m.PageRenews(onlyExpiry: false, step);
                break;
            case Act.PageExtendsExpiry:
                m.PageRenews(onlyExpiry: true, step);
                break;
            case Act.TogglePageReadGate:
                if (m.Jar.Gate is null) m.Jar.Gate = new TaskCompletionSource();
                else m.Jar.Release();
                break;
            case Act.ToggleClearGate:
                if (m.Tray.ClearGate is null) m.Tray.ClearGate = new TaskCompletionSource();
                else m.Tray.ReleaseClear();
                break;
            case Act.ToggleClearError:
                m.Tray.ClearError = m.Tray.ClearError is null ? new UnauthorizedAccessException("locked") : null;
                break;
            case Act.ToggleIdentifyGate:
                if (m.Tray.IdentifyGate is null) m.Tray.IdentifyGate = new TaskCompletionSource();
                else m.Tray.ReleaseIdentify();
                break;
            case Act.ToggleFreezeGate:
                if (m.Jar.FreezeGate is null) m.Jar.FreezeGate = new TaskCompletionSource();
                else { var g = m.Jar.FreezeGate; m.Jar.FreezeGate = null; g.TrySetResult(); }
                break;
            case Act.ToggleIdentifyError:
                m.Tray.IdentifyError = m.Tray.IdentifyError is null ? new HttpRequestException("offline") : null;
                break;
            case Act.ToggleReadError:
                m.Jar.ReadError = m.Jar.ReadError is null ? new InvalidOperationException("read failed") : null;
                break;
            case Act.ToggleFreezeError:
                m.Jar.FreezeError = m.Jar.FreezeError is null ? new TimeoutException("page did not stop") : null;
                break;
        }
    }

    private static void Run(IReadOnlyList<Act> acts, string name, PumpContext pump)
    {
        var m = new Model();
        for (var step = 0; step < acts.Count; step++)
        {
            Apply(m, acts[step], step, $"{name} step {step}");
            pump.RunPending();
            m.CheckSafety(name, step);
        }

        // Let everything finish: faults cleared, gates opened.
        m.Tray.ClearError = null;
        m.Tray.IdentifyError = null;
        m.Jar.ReadError = null;
        m.Jar.FreezeError = null;
        m.Jar.Release();
        m.Tray.ReleaseClear();
        m.Tray.ReleaseIdentify();
        if (m.Jar.FreezeGate is { } freeze) { m.Jar.FreezeGate = null; freeze.TrySetResult(); }
        pump.RunPending();
        Assert.True(m.Pending.All(t => t.IsCompleted), $"{name}: an operation never finished");
        Assert.True(m.Pending.All(t => !t.IsFaulted && !t.IsCanceled), $"{name}: an operation threw or was cancelled");

        // The first exit read-back is the one the app acts on: it must itself allow exit, and the state it leaves
        // must already be right (review R5-07: not only after a second read-back).
        var final1 = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        pump.RunPending();
        Assert.True(final1.IsCompletedSuccessfully, $"{name}: the first exit read-back did not complete");
        Assert.False(final1.Result.BlocksExit, $"{name}: the first exit read-back blocks: {final1.Result}");
        Assert.False(final1.Result.NeedsUserAttention, $"{name}: the first exit read-back reports {final1.Result}");
        m.CheckSafety(name, acts.Count);
        Assert.True(!m.LeftEpochs.Contains(m.Tray.Epoch), $"{name}: exit allowed while the tray still stands on sign-in {m.Tray.Epoch}, which the page left");
        Assert.False(m.Sync.HasPendingTrayClear, $"{name}: exit allowed with a tray clear pending");
        Assert.False(m.Sync.HasPendingVerification, $"{name}: exit allowed with the page not settled");
        Assert.False(m.Sync.IsActive, $"{name}: the exit read-back left a live page session");

        // A second exit read-back (a retry) finds nothing left to do.
        var final2 = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        pump.RunPending();
        Assert.True(final2.IsCompletedSuccessfully, $"{name}: the second exit read-back did not complete");
        Assert.Equal(WebShellSyncOutcomeKind.Skipped, final2.Result.Kind);
        m.CheckSafety(name, acts.Count + 1);
    }

    /// <summary>
    /// An exit read-back at any point of the run: when it lets exit go ahead, everything is settled at that moment
    /// (no page left unread or unconfirmed, no tray clear pending, the tray not on a sign-in the page left).
    /// </summary>
    private static Task Final(Model m, int step, string where)
    {
        var task = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        return task.ContinueWith(t =>
        {
            if (t.IsCompletedSuccessfully)
            {
                m.Decided(t.Result, t.Result.Kind, step);
            }

            if (t.IsCompletedSuccessfully && !t.Result.BlocksExit)
            {
                if (m.Sync.HasPendingVerification || m.Sync.HasPendingTrayClear || m.LeftEpochs.Contains(m.Tray.Epoch))
                {
                    m.Violations.Add($"exit read-back of {where} allowed exit ({t.Result.Kind}) with the page unsettled "
                        + $"(pending page {m.Sync.HasPendingVerification}, pending clear {m.Sync.HasPendingTrayClear}, tray on a left sign-in {m.LeftEpochs.Contains(m.Tray.Epoch)})");
                }
            }

            t.GetAwaiter().GetResult();
        }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }

    /// <summary>
    /// An open; when it reports success the page holds the tray's current session at that moment, or a value the
    /// page itself set after the open read it (a live page can act at any time; the next read-back decides).
    /// </summary>
    private static Task Open(Model m, int step, string where)
    {
        var requested = m.Tray.Read();
        var task = m.Sync.BeginAsync(Origin, requested);
        return task.ContinueWith(t =>
        {
            if (t.IsCompletedSuccessfully)
            {
                m.Decided(t.Result, t.Result.Outcome.Kind, step);
            }

            if (t.IsCompletedSuccessfully && t.Result.Started)
            {
                var tray = m.Tray.Read();
                var page = m.Jar.Value();
                if (m.Sync.IsActive && page != tray.Cookies.FirstOrDefault()?.Value && !m.PageActed)
                {
                    m.Violations.Add($"open of {where} started with page {m.Jar.Value()} but tray {tray.Cookies.FirstOrDefault()?.Value}");
                }
            }

            t.GetAwaiter().GetResult();
        }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }
}
