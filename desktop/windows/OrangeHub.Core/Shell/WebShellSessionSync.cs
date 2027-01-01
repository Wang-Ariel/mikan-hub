using OrangeHub.Core.Http;
using OrangeHub.Core.Security;

namespace OrangeHub.Core.Shell;

/// <summary>The WebView2 cookie store (and page), as seen by <see cref="WebShellSessionSync"/>.</summary>
public interface IWebShellCookieJar
{
    /// <summary>False while WebView2 is not running (its InPrivate store then holds no cookies).</summary>
    bool IsReady { get; }

    Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync();

    /// <summary>
    /// Stops the current page (navigates it to about:blank and waits for that), so nothing in it can change its
    /// cookies any more; a read after this is final. Throws when the page could not be stopped.
    /// </summary>
    Task FreezeAsync();

    void Set(WebShellCookieDescriptor cookie);

    void Delete(WebShellCookieDescriptor cookie);

    void DeleteAll();
}

/// <summary>The tray's DPAPI-backed session, as seen by <see cref="WebShellSessionSync"/>.</summary>
public interface IWebShellTraySession
{
    /// <summary>The published session: epoch, revision, server and cookies as one immutable value.</summary>
    SessionStateSnapshot Read();

    /// <summary>
    /// Clears the session only while the tray is still signed in as in <paramref name="epoch"/>; returns the new
    /// epoch, or null when another session was committed (nothing cleared). Throws when deleting the DPAPI file
    /// fails (nothing cleared).
    /// </summary>
    Task<long?> TryClearAsync(long epoch);

    /// <summary>The user id <paramref name="cookies"/> sign in, or null for nobody; throws when it cannot be told.</summary>
    Task<string?> IdentifyAsync(IReadOnlyList<StoredCookie> cookies);

    /// <summary>
    /// Writes renewed cookies back only while the tray is still at <paramref name="expected"/>; returns the new
    /// published state, or null (nothing written). Throws when the DPAPI write fails.
    /// </summary>
    Task<SessionStateSnapshot?> TryRenewAsync(SessionStateSnapshot expected, IReadOnlyList<StoredCookie> renewed);
}

public enum WebShellSyncOutcomeKind
{
    /// <summary>No page session and nothing pending.</summary>
    Skipped,

    /// <summary>A page session was started: the tray cookies were injected into an empty store.</summary>
    PageStarted,

    /// <summary>The page still holds the tray session.</summary>
    NoChange,

    /// <summary>The page renewed the session for the same user; the renewal was written to DPAPI.</summary>
    RenewedInWeb,

    /// <summary>The page changed its session cookie but whether it is the same user could not be told yet.</summary>
    RenewalUnconfirmed,

    /// <summary>The page left the tray session (signed out); the tray session was cleared.</summary>
    SignedOutInWeb,

    /// <summary>The tray's session ended or changed: the page session was dropped and its cookies cleared.</summary>
    TraySessionEnded,

    /// <summary>An open was requested for a tray session that is no longer current: nothing was opened.</summary>
    Stale,

    /// <summary>The tray has no session the page can use.</summary>
    NoTraySession,

    /// <summary>Reading (or stopping) the page failed; a page being retired stays pending until it is read.</summary>
    ReadFailed,

    /// <summary>Writing a verified renewal to DPAPI failed; it is tried again by the next read-back.</summary>
    WriteFailed,

    /// <summary>The page signed out but clearing DPAPI failed; the clear stays pending and is retried.</summary>
    TrayClearFailed,

    /// <summary>Changing the page cookies failed (retried by the next operation).</summary>
    PageUpdateFailed,

    /// <summary>The final read-back before exit did not finish in time.</summary>
    TimedOut,
}

public sealed record WebShellSyncOutcome(WebShellSyncOutcomeKind Kind, string? Detail = null)
{
    public static WebShellSyncOutcome Of(WebShellSyncOutcomeKind kind, Exception error) =>
        new(kind, $"{error.GetType().Name}: {error.Message}");

    /// <summary>Failures are shown to the user; nothing is dropped silently.</summary>
    public bool NeedsUserAttention => Kind is WebShellSyncOutcomeKind.ReadFailed
        or WebShellSyncOutcomeKind.WriteFailed
        or WebShellSyncOutcomeKind.RenewalUnconfirmed
        or WebShellSyncOutcomeKind.TrayClearFailed
        or WebShellSyncOutcomeKind.PageUpdateFailed
        or WebShellSyncOutcomeKind.NoTraySession
        or WebShellSyncOutcomeKind.TimedOut;

    /// <summary>Exit must not go ahead silently: a sign-out or renewal in the page may not have reached the tray.</summary>
    public bool BlocksExit => Kind is WebShellSyncOutcomeKind.ReadFailed
        or WebShellSyncOutcomeKind.WriteFailed
        or WebShellSyncOutcomeKind.TrayClearFailed
        or WebShellSyncOutcomeKind.TimedOut;

    public string UserMessage => Kind switch
    {
        WebShellSyncOutcomeKind.ReadFailed => $"无法读取主界面的登录状态，主界面里的退出登录或续期可能未同步到本机：{Detail}",
        WebShellSyncOutcomeKind.WriteFailed => $"主界面续期的登录凭据未能保存到本机，稍后会自动重试：{Detail}",
        WebShellSyncOutcomeKind.RenewalUnconfirmed => $"主界面的登录凭据已更新，但暂时无法确认是否为同一账号，已暂不保存，稍后会重试：{Detail}",
        WebShellSyncOutcomeKind.TrayClearFailed => $"主界面已退出登录，但清除本机登录凭据失败，稍后会自动重试：{Detail}",
        WebShellSyncOutcomeKind.PageUpdateFailed => $"未能更新主界面的登录状态：{Detail}",
        WebShellSyncOutcomeKind.NoTraySession => "本机登录凭据中没有可用于主界面的会话，请重新登录 Mikan Hub。",
        WebShellSyncOutcomeKind.TimedOut => "退出前未能在限定时间内确认主界面的登录状态。",
        _ => string.Empty,
    };
}

/// <summary>The result of opening the page session; the page may be shown only when <see cref="Started"/>.</summary>
public sealed record WebShellBeginResult(bool Started, WebShellSyncOutcome Outcome)
{
    /// <summary>Why the open stopped, for the user.</summary>
    public string FailureMessage => Outcome.Kind switch
    {
        WebShellSyncOutcomeKind.SignedOutInWeb => "主界面已退出登录，请先重新登录 Mikan Hub。",
        WebShellSyncOutcomeKind.TraySessionEnded or WebShellSyncOutcomeKind.Stale => "登录状态刚刚发生变化，请重新打开主界面。",
        _ => Outcome.UserMessage,
    };
}

/// <summary>The page signed out and the tray session of <see cref="ClearedEpoch"/> was cleared.</summary>
public sealed record WebShellSignedOutInWeb(long ClearedEpoch, long EpochAfterClear);

/// <summary>
/// Keeps the WebView2 page session consistent with the tray's DPAPI session. The tray is the source of truth: the
/// page gets the tray's cookies when it opens; afterwards it can sign out, or renew the same user's session, and
/// nothing else reaches the tray. The model:
/// <list type="number">
/// <item><b>One queue.</b> Open, read-back, reset and the final read-back run one at a time on a serial queue.</item>
/// <item><b>Versioned tray session.</b> Every tray change is committed with a new revision (and, when who is signed
/// in may change, a new epoch) in <see cref="OrangeHubHttpClient"/>'s critical section. A page session remembers
/// the epoch and revision it was opened with; an open carries the version it was requested for and is abandoned
/// (page reset to blank) if the tray has moved on.</item>
/// <item><b>Fresh reads, final checks, frozen pages.</b> Every operation reads the page anew after it started. A
/// page session is ended (retired) only after the page was stopped (<see cref="IWebShellCookieJar.FreezeAsync"/>)
/// and read once more: from then on it cannot change its login state, so a sign-out can no longer slip in between
/// the last read and the injection of the next session. If that read fails, the page stays pending and nothing
/// opens until it has been read.</item>
/// <item><b>Sign-out and verified renewal.</b> A page that no longer holds the injected cookies left the session:
/// the tray session of that sign-in is cleared (conditional on the epoch). A page that holds them with a new value
/// or a later expiry (same scope, HttpOnly and Secure kept) renewed them: a new value is written back only after
/// the server confirmed it signs in the same user as the tray's cookie, and only to the tray version it was
/// checked against; another user, or nobody, is a sign-out; an unanswered check changes nothing and is retried.</item>
/// <item><b>Pending clears and events.</b> Failed clears stay pending and are executed again by the next operation.
/// A successful clear raises <see cref="SignedOutInWeb"/> once, whoever caused it; a dropped page session raises
/// <see cref="PageSessionEnded"/>.</item>
/// </list>
/// All members are called on one thread (the UI thread); events are raised on it.
/// </summary>
public sealed class WebShellSessionSync
{
    private readonly IWebShellCookieJar _jar;
    private readonly IWebShellTraySession _tray;
    private readonly Func<DateTimeOffset> _clock;
    private Task _tail = Task.CompletedTask;
    private PageSession? _page;
    private bool _jarClearPending = true;
    private long? _trayClearPending;
    private QueuedOperation? _queuedSync;
    private QueuedOperation? _queuedFinal;

    public WebShellSessionSync(IWebShellCookieJar jar, IWebShellTraySession tray, Func<DateTimeOffset>? clock = null)
    {
        _jar = jar ?? throw new ArgumentNullException(nameof(jar));
        _tray = tray ?? throw new ArgumentNullException(nameof(tray));
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    /// <summary>The page left the tray session and the tray session was cleared (raised once per clear).</summary>
    public event Action<WebShellSignedOutInWeb>? SignedOutInWeb;

    /// <summary>The page session was dropped; the window must not show its page any more.</summary>
    public event Action? PageSessionEnded;

    /// <summary>True while a page session exists, is not being retired, and the tray is still at its version.</summary>
    public bool IsActive => _page is { Frozen: false } page && _tray.Read() is var tray
        && tray.Epoch == page.Epoch && tray.Revision == page.Revision;

    /// <summary>True while <paramref name="requested"/> is still the tray's current session version.</summary>
    public bool IsCurrent(SessionStateSnapshot requested) => _tray.Read().IsSameVersion(requested);

    public long? PageEpoch => _page?.Epoch;

    /// <summary>A page being retired could not be read yet; nothing opens until it has been.</summary>
    public bool HasPendingVerification => _page is { Frozen: true };

    public bool HasPendingTrayClear => _trayClearPending is not null;

    public bool HasPendingPageClear => _jarClearPending;

    /// <summary>
    /// Opens the page session for <paramref name="origin"/> as the tray session <paramref name="requested"/>, which
    /// the caller read before anything else. It is abandoned (Stale, page reset) unless that is still the
    /// current session and server when it runs, before injecting and after injecting.
    /// </summary>
    public Task<WebShellBeginResult> BeginAsync(Uri origin, SessionStateSnapshot requested)
    {
        ArgumentNullException.ThrowIfNull(origin);
        ArgumentNullException.ThrowIfNull(requested);
        return Enqueue(() => BeginCoreAsync(origin, requested));
    }

    /// <summary>
    /// A fresh read-back of the page. A caller joins a read-back that is queued but not started yet (it reads
    /// after this call), never one that already started.
    /// </summary>
    public Task<WebShellSyncOutcome> SyncAsync()
    {
        if (_queuedSync is { Started: false } queued)
        {
            return queued.Task!;
        }

        var next = new QueuedOperation();
        _queuedSync = next;
        next.Task = Enqueue(() =>
        {
            next.Started = true;
            return SyncCoreAsync();
        });
        return next.Task;
    }

    /// <summary>The tray's session ended or changed: retires the page session and clears the page cookies.</summary>
    public Task<WebShellSyncOutcome> ResetAsync() => Enqueue(async () =>
    {
        if (_page is { } page)
        {
            var retired = await RetireAsync(page);
            if (retired.Kind != WebShellSyncOutcomeKind.TraySessionEnded)
            {
                return retired;
            }
        }

        var settled = await SettlePendingAsync();
        return settled ?? new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
    });

    /// <summary>
    /// The last read-back before exit, within <paramref name="timeout"/>. Every call is answered by a read-back that
    /// starts after the call (it joins one that is queued but not started, otherwise queues a new one), so a retry
    /// after a timeout never reports a state read before it.
    /// </summary>
    public async Task<WebShellSyncOutcome> FinalSyncAsync(TimeSpan timeout)
    {
        if (_queuedFinal is not { Started: false } final)
        {
            final = new QueuedOperation();
            var op = final;
            _queuedFinal = op;
            op.Task = Enqueue(() =>
            {
                op.Started = true;
                return SyncCoreAsync();
            });
        }

        var work = final.Task!;
        var finished = await Task.WhenAny(work, Task.Delay(timeout));
        return finished == work ? await work : new WebShellSyncOutcome(WebShellSyncOutcomeKind.TimedOut);
    }

    private Task<T> Enqueue<T>(Func<Task<T>> operation)
    {
        var task = RunAfterAsync(_tail, operation);
        _tail = task;
        return task;
    }

    private static async Task<T> RunAfterAsync<T>(Task previous, Func<Task<T>> operation)
    {
        if (!previous.IsCompleted)
        {
            // Only the order matters here; the previous operation's own caller observes its result or exception.
            await previous.ContinueWith(static _ => { }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }

        return await operation();
    }

    private async Task<WebShellBeginResult> BeginCoreAsync(Uri origin, SessionStateSnapshot requested)
    {
        var settled = await SettlePendingAsync();
        if (settled is { NeedsUserAttention: true } or { Kind: WebShellSyncOutcomeKind.SignedOutInWeb })
        {
            return new WebShellBeginResult(false, settled);
        }

        if (_page is { } page)
        {
            if (!page.Frozen && IsStillRequested(origin, requested)
                && page.Epoch == requested.Epoch && page.Revision == requested.Revision
                && WebShellNavigationPolicy.OriginEquals(page.Origin, origin))
            {
                // Reopening the same session: keep the page only if a fresh read shows it still holds the session.
                var readBack = await ReadBackAsync(page);
                if (readBack.Kind is not (WebShellSyncOutcomeKind.NoChange or WebShellSyncOutcomeKind.RenewedInWeb)
                    || !ReferenceEquals(_page, page))
                {
                    return new WebShellBeginResult(false, readBack);
                }

                // Still this page's version (an adopted renewal advanced it) and server.
                return IsActive && IsStillOrigin(origin)
                    ? new WebShellBeginResult(true, readBack)
                    : await AbandonAsync();
            }

            // Any other open replaces the page: it is stopped and read a last time first.
            var retired = await RetireAsync(page);
            if (retired.Kind != WebShellSyncOutcomeKind.TraySessionEnded)
            {
                // The old page signed out, or could not be checked: no new page on top of that.
                return new WebShellBeginResult(false, retired);
            }
        }

        if (!IsStillRequested(origin, requested))
        {
            return await AbandonAsync();
        }

        if (!_jar.IsReady)
        {
            return new WebShellBeginResult(false, new WebShellSyncOutcome(WebShellSyncOutcomeKind.PageUpdateFailed, "WebView2 尚未启动"));
        }

        var failure = ClearPageCookies();
        if (failure is not null)
        {
            return new WebShellBeginResult(false, failure);
        }

        var bridge = new WebShellCookieBridge(origin);
        var session = bridge.SessionCookies(requested.Cookies, _clock());
        if (session.Count == 0)
        {
            return new WebShellBeginResult(false, new WebShellSyncOutcome(WebShellSyncOutcomeKind.NoTraySession));
        }

        // Final checks around the only side effect that gives the page a session.
        if (!IsStillRequested(origin, requested))
        {
            return await AbandonAsync();
        }

        try
        {
            foreach (var cookie in session)
            {
                _jar.Set(bridge.ToDescriptor(cookie));
            }
        }
        catch (Exception ex)
        {
            ClearPageCookies();
            return new WebShellBeginResult(false, WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.PageUpdateFailed, ex));
        }

        if (!IsStillRequested(origin, requested))
        {
            ClearPageCookies();
            return await AbandonAsync();
        }

        _page = new PageSession(origin, bridge, requested.Epoch, requested.Revision, session);
        return new WebShellBeginResult(true, new WebShellSyncOutcome(WebShellSyncOutcomeKind.PageStarted, $"epoch {requested.Epoch}"));
    }

    private bool IsStillRequested(Uri origin, SessionStateSnapshot requested) =>
        _tray.Read().IsSameVersion(requested) && IsStillOrigin(origin);

    private bool IsStillOrigin(Uri origin) =>
        _tray.Read().Origin is { } currentOrigin && WebShellNavigationPolicy.OriginEquals(currentOrigin, origin);

    /// <summary>
    /// The open belongs to a tray session that is no longer current: nothing opens, the page is reset. A page
    /// session still open is retired first, so a sign-out in it is not lost.
    /// </summary>
    private async Task<WebShellBeginResult> AbandonAsync()
    {
        if (_page is { } page)
        {
            var retired = await RetireAsync(page);
            if (retired.Kind != WebShellSyncOutcomeKind.TraySessionEnded)
            {
                return new WebShellBeginResult(false, retired);
            }
        }

        _jarClearPending = true;
        var failure = _jar.IsReady ? ClearPageCookies() : null;
        return new WebShellBeginResult(false, failure ?? new WebShellSyncOutcome(WebShellSyncOutcomeKind.Stale));
    }

    private async Task<WebShellSyncOutcome> SyncCoreAsync()
    {
        var settled = await SettlePendingAsync();
        if (settled is { NeedsUserAttention: true })
        {
            return settled;
        }

        if (_page is not { } page)
        {
            return settled ?? new WebShellSyncOutcome(WebShellSyncOutcomeKind.Skipped);
        }

        // A page left pending by a failed retirement is read again before anything else.
        return page.Frozen ? await RetireAsync(page) : await ReadBackAsync(page);
    }

    /// <summary>
    /// What earlier operations left to do: drops a page session whose sign-in is gone (no clear can apply to it),
    /// retries a pending DPAPI clear (only while the tray is still signed in as then) and a pending page-cookie
    /// clear. Returns a failure (the work stays pending), a note of what happened, or null.
    /// </summary>
    private async Task<WebShellSyncOutcome?> SettlePendingAsync()
    {
        WebShellSyncOutcome? note = null;
        var tray = _tray.Read();
        if (_page is { } page && page.Epoch != tray.Epoch)
        {
            DropPage();
            note = new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        if (_trayClearPending is { } epoch)
        {
            if (tray.Epoch != epoch)
            {
                // Another sign-in or sign-out was committed: nothing of the signed-out session is left to clear.
                _trayClearPending = null;
            }
            else
            {
                var cleared = await ClearPendingTrayAsync();
                if (cleared.NeedsUserAttention)
                {
                    return cleared;
                }

                note = cleared;
            }
        }

        if (_jarClearPending && _jar.IsReady && _page is null)
        {
            var failure = ClearPageCookies();
            if (failure is not null)
            {
                return failure;
            }
        }

        return note;
    }

    /// <summary>A fresh read of the page (started by this operation), then the tray, then the decision.</summary>
    private async Task<WebShellSyncOutcome> ReadBackAsync(PageSession page)
    {
        IReadOnlyList<WebShellCookieDescriptor> web;
        try
        {
            web = await _jar.GetAllAsync();
        }
        catch (Exception ex)
        {
            return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.ReadFailed, ex);
        }

        if (!ReferenceEquals(_page, page))
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        var tray = _tray.Read();
        var now = _clock();
        var state = page.Bridge.Classify(page.Injected, web, now);
        if (state.Kind == WebShellPageSessionKind.Left)
        {
            // Checked first: a page that lost the session signed out, whatever the tray did meanwhile. A page can
            // only regain a session through an injection into an empty store, so this cannot be a stale reading.
            return await PageLeftSessionAsync(page, tray);
        }

        if (tray.Epoch != page.Epoch || tray.Revision != page.Revision)
        {
            // The tray moved on: the page is stopped and read once more before it is dropped.
            return await RetireAsync(page);
        }

        if (state.Kind == WebShellPageSessionKind.Renewed)
        {
            return await AdoptRenewalAsync(page, tray, state);
        }

        try
        {
            foreach (var foreign in page.Bridge.SelectCookiesOutsideOrigin(web, now))
            {
                _jar.Delete(foreign);
            }
        }
        catch (Exception ex)
        {
            return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.PageUpdateFailed, ex);
        }

        return new WebShellSyncOutcome(WebShellSyncOutcomeKind.NoChange);
    }

    /// <summary>
    /// A renewal in the page. A new value must sign in the same user as the tray's cookie (asked of the server);
    /// the page is read again right before the write, which goes only to the tray version read before.
    /// </summary>
    private async Task<WebShellSyncOutcome> AdoptRenewalAsync(PageSession page, SessionStateSnapshot tray, WebShellPageSession state)
    {
        if (!state.OnlyExpiryChanged)
        {
            string? before, after;
            try
            {
                before = await _tray.IdentifyAsync(page.Injected);
                after = await _tray.IdentifyAsync(state.Cookies);
            }
            catch (Exception ex)
            {
                // Cannot tell: nothing is written and nothing is signed out; the next read-back asks again.
                return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.RenewalUnconfirmed, ex);
            }

            if (!ReferenceEquals(_page, page))
            {
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
            }

            if (before is null || after is null || before != after)
            {
                // Another user, or nobody: never adopted, the page left the tray's session.
                return await PageLeftSessionAsync(page, _tray.Read());
            }
        }

        // Final check before the write: the page still holds exactly these cookies.
        IReadOnlyList<WebShellCookieDescriptor> web;
        try
        {
            web = await _jar.GetAllAsync();
        }
        catch (Exception ex)
        {
            return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.ReadFailed, ex);
        }

        if (!ReferenceEquals(_page, page))
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        var again = page.Bridge.Classify(page.Injected, web, _clock());
        if (again.Kind == WebShellPageSessionKind.Left)
        {
            return await PageLeftSessionAsync(page, _tray.Read());
        }

        if (again.Kind != WebShellPageSessionKind.Renewed || !SameValues(again.Cookies, state.Cookies))
        {
            // It changed again meanwhile: decided afresh by the next read-back.
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.RenewalUnconfirmed, "主界面的登录凭据仍在变化");
        }

        SessionStateSnapshot? written;
        try
        {
            written = await _tray.TryRenewAsync(tray, state.Cookies);
        }
        catch (Exception ex)
        {
            return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.WriteFailed, ex);
        }

        if (!ReferenceEquals(_page, page))
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        if (written is null)
        {
            // The tray moved on before the write: nothing was written; the page is retired.
            return await RetireAsync(page);
        }

        page.Injected = state.Cookies;
        page.Revision = written.Revision;
        return new WebShellSyncOutcome(WebShellSyncOutcomeKind.RenewedInWeb);
    }

    private static bool SameValues(IReadOnlyList<StoredCookie> a, IReadOnlyList<StoredCookie> b) =>
        a.Count == b.Count && a.Zip(b).All(p => p.First.Name == p.Second.Name && p.First.Value == p.Second.Value
            && p.First.ExpiresUtc == p.Second.ExpiresUtc);

    /// <summary>
    /// Ends a page session. While the tray is still signed in as the page's sign-in, the page is first stopped
    /// (<see cref="IWebShellCookieJar.FreezeAsync"/>) and then read: that read is final, so a sign-out in it is
    /// never lost. If stopping or reading fails, the page session stays, frozen and pending, and nothing opens
    /// until a later operation has read it.
    /// </summary>
    private async Task<WebShellSyncOutcome> RetireAsync(PageSession page)
    {
        if (_tray.Read().Epoch == page.Epoch && _jar.IsReady)
        {
            IReadOnlyList<WebShellCookieDescriptor> web;
            try
            {
                if (!page.Frozen)
                {
                    // Marked only once the page has really stopped: a page that failed to stop can still change
                    // its cookies, so no read of it may be taken as final.
                    await _jar.FreezeAsync();
                    page.Frozen = true;
                }

                web = await _jar.GetAllAsync();
            }
            catch (Exception ex)
            {
                return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.ReadFailed, ex);
            }

            if (!ReferenceEquals(_page, page))
            {
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
            }

            var tray = _tray.Read();
            var state = page.Bridge.Classify(page.Injected, web, _clock());
            if (state.Kind == WebShellPageSessionKind.Left && tray.Epoch == page.Epoch)
            {
                return await PageLeftSessionAsync(page, tray);
            }

            if (state.Kind == WebShellPageSessionKind.Renewed && !state.OnlyExpiryChanged && tray.Epoch == page.Epoch)
            {
                // A new value in a page that is going away: it is only kept as the tray's session if verified
                // as the same user; anything else is treated as the page leaving.
                string? before, after;
                try
                {
                    before = await _tray.IdentifyAsync(page.Injected);
                    after = await _tray.IdentifyAsync(state.Cookies);
                }
                catch (Exception ex)
                {
                    return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.ReadFailed, ex);
                }

                if (!ReferenceEquals(_page, page))
                {
                    return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
                }

                if (before is null || after is null || before != after)
                {
                    return await PageLeftSessionAsync(page, _tray.Read());
                }
            }
        }

        DropPage();
        return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
    }

    private async Task<WebShellSyncOutcome> PageLeftSessionAsync(PageSession page, SessionStateSnapshot tray)
    {
        DropPage();
        if (tray.Epoch != page.Epoch)
        {
            // The tray is signed in differently by now: that newer session is not the one the page left.
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        _trayClearPending = page.Epoch;
        return await ClearPendingTrayAsync();
    }

    private async Task<WebShellSyncOutcome> ClearPendingTrayAsync()
    {
        var epoch = _trayClearPending!.Value;
        long? after;
        try
        {
            after = await _tray.TryClearAsync(epoch);
        }
        catch (Exception ex)
        {
            return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.TrayClearFailed, ex);
        }

        _trayClearPending = null;
        if (after is not { } epochAfter)
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        SignedOutInWeb?.Invoke(new WebShellSignedOutInWeb(epoch, epochAfter));
        return new WebShellSyncOutcome(WebShellSyncOutcomeKind.SignedOutInWeb);
    }

    private void DropPage()
    {
        if (_page is null)
        {
            return;
        }

        _page = null;
        _jarClearPending = true;
        if (_jar.IsReady)
        {
            // A failure stays pending and is reported by the next operation.
            ClearPageCookies();
        }

        PageSessionEnded?.Invoke();
    }

    private WebShellSyncOutcome? ClearPageCookies()
    {
        try
        {
            _jar.DeleteAll();
            _jarClearPending = false;
            return null;
        }
        catch (Exception ex)
        {
            _jarClearPending = true;
            return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.PageUpdateFailed, ex);
        }
    }

    private sealed class QueuedOperation
    {
        public bool Started { get; set; }

        public Task<WebShellSyncOutcome>? Task { get; set; }
    }

    private sealed class PageSession
    {
        public PageSession(Uri origin, WebShellCookieBridge bridge, long epoch, long revision, IReadOnlyList<StoredCookie> injected)
        {
            Origin = origin;
            Bridge = bridge;
            Epoch = epoch;
            Revision = revision;
            Injected = injected;
        }

        public Uri Origin { get; }

        public WebShellCookieBridge Bridge { get; }

        public long Epoch { get; }

        /// <summary>The tray revision the page's cookies correspond to (advanced by an adopted renewal).</summary>
        public long Revision { get; set; }

        /// <summary>The page's cookies as last agreed with the tray (replaced by an adopted renewal).</summary>
        public IReadOnlyList<StoredCookie> Injected { get; set; }

        /// <summary>Stopped for retirement: it can no longer change its cookies and is not shown.</summary>
        public bool Frozen { get; set; }
    }
}
