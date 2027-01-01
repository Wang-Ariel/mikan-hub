using OrangeHub.Core.Http;
using OrangeHub.Core.Shell;
using Xunit;
using static OrangeHub.Core.Tests.WebShellSessionSyncTests;

namespace OrangeHub.Core.Tests;

/// <summary>
/// Random interleavings of opens, read-backs, resets and exit read-backs with tray commits (sign-in, start of a
/// sign-out, sign-out, rotation), page sign-outs and page sign-ins, paused page reads and paused or failing tray
/// clears. 1000 fixed seeds; every continuation runs on one pumped thread like the app's UI thread, so each seed
/// replays exactly. After every step and at the end the invariants hold:
/// no mixed accounts, no revived sign-out, no stale result written to the tray.
/// </summary>
public sealed class WebShellSessionSyncStressTests
{
    private const int Seeds = 1000;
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
        public readonly HashSet<string> LeftTokens = new();
        public readonly HashSet<long> LeftEpochs = new();
        public readonly List<Task> Pending = new();
        public int Accounts;
        public int Tokens;

        public Model()
        {
            Sync = new WebShellSessionSync(Jar, Tray, () => Now);
            SignIn();
            // A session cookie is only ever written into the page while it is the tray's current published session.
            // Recorded, not thrown: the synchronizer catches exceptions from the cookie store.
            Jar.OnSet = cookie =>
            {
                if (!Tray.Read().Cookies.Any(c => c.Name == cookie.Name && c.Value == cookie.Value))
                {
                    StaleInjections.Add($"injected {cookie.Value}, tray session {string.Join(", ", Tray.Read().Cookies.Select(c => c.Value))}");
                }
            };
        }

        public readonly List<string> StaleInjections = new();

        public string CurrentAccount => Issued.TryGetValue(Tray.Value() ?? string.Empty, out var i) ? i.Account : "none";

        public void SignIn()
        {
            var account = $"acct{++Accounts}";
            var token = $"{account}-t{++Tokens}";
            Tray.CommitSignIn(Token(token));
            Issued[token] = (account, Tray.Epoch);
        }

        public void Rotate()
        {
            var current = Tray.Value();
            if (current is null || !Issued.TryGetValue(current, out var info))
            {
                return;
            }

            var token = $"{info.Account}-t{++Tokens}";
            Tray.Rotate(Token(token));
            Issued[token] = (info.Account, Tray.Epoch);
        }

        /// <summary>The page leaves the session it holds: recorded when that is the tray's current sign-in.</summary>
        public void PageLeaves(bool signInElsewhere)
        {
            var held = Jar.Value();
            if (held is not null && Issued.TryGetValue(held, out var info) && Sync.PageEpoch == Tray.Epoch && info.Epoch == Tray.Epoch)
            {
                LeftEpochs.Add(Tray.Epoch);
                LeftTokens.Add(held);
            }
            else if (held is not null)
            {
                LeftTokens.Add(held);
            }

            if (signInElsewhere)
            {
                Jar.PageSets($"intruder-{++Tokens}");
            }
            else
            {
                Jar.PageSignsOut();
            }
        }

        public void CheckSafety(int seed, int step)
        {
            Assert.True(StaleInjections.Count == 0, $"seed {seed} step {step}: {string.Join("; ", StaleInjections)}");
            var issuedInJar = Jar.Cookies.Select(c => c.Value).Where(Issued.ContainsKey).ToList();
            var accountsInJar = issuedInJar.Select(t => Issued[t].Account).Distinct().ToList();
            Assert.True(accountsInJar.Count <= 1, $"seed {seed} step {step}: two accounts in the page: {string.Join(", ", issuedInJar)}");
            Assert.True(!issuedInJar.Any(LeftTokens.Contains), $"seed {seed} step {step}: a signed-out session came back: {string.Join(", ", issuedInJar)}");
            if (Sync.IsActive)
            {
                Assert.True(issuedInJar.All(t => t == Tray.Value()), $"seed {seed} step {step}: active page holds {string.Join(", ", issuedInJar)}, tray {Tray.Value()}");
            }

            Assert.True(Tray.ClearedEpochs.All(LeftEpochs.Contains),
                $"seed {seed} step {step}: cleared sign-ins {string.Join(", ", Tray.ClearedEpochs)} the page never left ({string.Join(", ", LeftEpochs)})");
        }
    }

    [Fact]
    public void RandomInterleavings_KeepTheInvariants()
    {
        var previous = SynchronizationContext.Current;
        var pump = new PumpContext();
        SynchronizationContext.SetSynchronizationContext(pump);
        try
        {
            for (var seed = 0; seed < Seeds; seed++)
            {
                RunSeed(seed, pump);
            }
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
            switch (rnd.Next(14))
            {
                case 0:
                case 1:
                    m.Pending.Add(m.Sync.BeginAsync(Origin, m.Tray.Read()));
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
                    if (m.Jar.Gate is null) m.Jar.Gate = new TaskCompletionSource();
                    else m.Jar.Release();
                    break;
                case 12:
                    if (m.Tray.ClearGate is null) m.Tray.ClearGate = new TaskCompletionSource();
                    else m.Tray.ReleaseClear();
                    break;
                case 13:
                    m.Tray.ClearError = m.Tray.ClearError is null ? new UnauthorizedAccessException("locked") : null;
                    break;
            }

            pump.RunPending();
            m.CheckSafety(seed, step);
        }

        // Let everything finish, then two exit read-backs settle pending work.
        m.Tray.ClearError = null;
        m.Jar.Release();
        m.Tray.ReleaseClear();
        pump.RunPending();
        var final1 = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        pump.RunPending();
        var final2 = m.Sync.FinalSyncAsync(TimeSpan.FromMinutes(10));
        pump.RunPending();
        Assert.True(m.Pending.All(t => t.IsCompleted), $"seed {seed}: an operation never finished");
        Assert.True(final1.IsCompleted && final2.IsCompleted, $"seed {seed}: the exit read-back never finished");
        Assert.True(m.Pending.All(t => !t.IsFaulted), $"seed {seed}: an operation threw");
        m.CheckSafety(seed, Steps);

        // A sign-in the page left never survives: it was cleared or superseded.
        Assert.True(!m.LeftEpochs.Contains(m.Tray.Epoch), $"seed {seed}: the tray still stands on sign-in {m.Tray.Epoch}, which the page left");
        Assert.False(m.Sync.HasPendingTrayClear, $"seed {seed}: a tray clear is still pending");
    }
}
