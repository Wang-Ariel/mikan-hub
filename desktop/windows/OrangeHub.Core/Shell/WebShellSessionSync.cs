using OrangeHub.Core.Http;
using OrangeHub.Core.Security;

namespace OrangeHub.Core.Shell;

/// <summary>The WebView2 cookie store, as seen by <see cref="WebShellSessionSync"/>.</summary>
public interface IWebShellCookieJar
{
    /// <summary>False while WebView2 is not running (its InPrivate store then holds no cookies).</summary>
    bool IsReady { get; }

    Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync();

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
}

public enum WebShellSyncOutcomeKind
{
    /// <summary>No page session and nothing pending.</summary>
    Skipped,

    /// <summary>A page session was started: the tray cookies were injected into an empty store.</summary>
    PageStarted,

    /// <summary>The page still holds the tray session.</summary>
    NoChange,

    /// <summary>The page left the tray session (signed out); the tray session was cleared.</summary>
    SignedOutInWeb,

    /// <summary>The tray's session ended or changed: the page session was dropped and its cookies cleared.</summary>
    TraySessionEnded,

    /// <summary>An open was requested for a tray session that is no longer current: nothing was opened.</summary>
    Stale,

    /// <summary>The tray has no session the page can use.</summary>
    NoTraySession,

    ReadFailed,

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
        or WebShellSyncOutcomeKind.TrayClearFailed
        or WebShellSyncOutcomeKind.PageUpdateFailed
        or WebShellSyncOutcomeKind.NoTraySession
        or WebShellSyncOutcomeKind.TimedOut;

    /// <summary>Exit must not go ahead silently: a sign-out in the page may not have reached the tray.</summary>
    public bool BlocksExit => Kind is WebShellSyncOutcomeKind.ReadFailed
        or WebShellSyncOutcomeKind.TrayClearFailed
        or WebShellSyncOutcomeKind.TimedOut;

    public string UserMessage => Kind switch
    {
        WebShellSyncOutcomeKind.ReadFailed => $"无法读取主界面的登录状态，主界面里的退出登录可能未同步到本机：{Detail}",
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
/// Keeps the WebView2 page session consistent with the tray's DPAPI session. The tray is the only source of
/// truth: the page gets the tray's cookies when it opens and can afterwards only leave that session. family-hub
/// issues the session cookie only at sign-in (30 days, no refresh token for desktop sessions) and never renews it
/// on other responses, so the page has no way to renew the tray's session (ARCHITECTURE 4.2). The model:
/// <list type="number">
/// <item><b>One queue.</b> Open, read-back, reset and the final read-back run one at a time on a serial queue.</item>
/// <item><b>Versioned tray session.</b> Every change of the tray session — sign-in, start and end of a sign-out,
/// 401 expiry, server switch, a cookie rotation by the server — is committed with a new revision (and, when who is
/// signed in may change, a new epoch) in <see cref="OrangeHubHttpClient"/>'s critical section. The page session
/// remembers the epoch and revision it was opened with and is valid only while both are current; an open
/// carries the version it was requested for and is abandoned (page reset to blank) if the tray has moved on.</item>
/// <item><b>Fresh reads, final checks.</b> Every operation reads the page anew after it started, reads the tray
/// after that, and checks the version again right before each side effect. Nothing read before the operation
/// started (or before a timeout) is reused.</item>
/// <item><b>The page can only sign out.</b> If the page no longer holds exactly the injected cookies, it left the
/// session: the tray session of that sign-in is cleared (conditional on the epoch, so a newer sign-in is never
/// cleared) and the page session ends. Tray values are never pushed into an existing page and page values are
/// never written to the tray, so a signed-out page cannot be revived and no account can mix into another.</item>
/// <item><b>Pending clears and events.</b> A failed clear stays pending and is executed again by the next
/// operation. A successful clear raises <see cref="SignedOutInWeb"/> once, whoever caused it; a dropped page
/// session raises <see cref="PageSessionEnded"/>.</item>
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

    /// <summary>True while a page session exists and the tray is still at its epoch and revision.</summary>
    public bool IsActive => _page is { } page && _tray.Read() is var tray && tray.Epoch == page.Epoch && tray.Revision == page.Revision;

    /// <summary>True while <paramref name="requested"/> is still the tray's current session version.</summary>
    public bool IsCurrent(SessionStateSnapshot requested) => _tray.Read().IsSameVersion(requested);

    public long? PageEpoch => _page?.Epoch;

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

    /// <summary>The tray's session ended or changed: drops the page session and clears the page cookies.</summary>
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

        if (!IsStillRequested(origin, requested))
        {
            return await AbandonAsync();
        }

        if (_page is { } page)
        {
            if (page.Epoch == requested.Epoch && page.Revision == requested.Revision
                && WebShellNavigationPolicy.OriginEquals(page.Origin, origin))
            {
                // Reopening the same session: keep the page only if a fresh read shows it still holds the session.
                var readBack = await ReadBackAsync(page);
                if (readBack.Kind != WebShellSyncOutcomeKind.NoChange || !ReferenceEquals(_page, page))
                {
                    return new WebShellBeginResult(false, readBack);
                }

                return IsStillRequested(origin, requested) ? new WebShellBeginResult(true, readBack) : await AbandonAsync();
            }

            var retired = await RetireAsync(page);
            if (retired.Kind != WebShellSyncOutcomeKind.TraySessionEnded)
            {
                // The old page signed out, or could not be checked: no new page on top of that.
                return new WebShellBeginResult(false, retired);
            }

            if (!IsStillRequested(origin, requested))
            {
                return await AbandonAsync();
            }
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

    private bool IsStillRequested(Uri origin, SessionStateSnapshot requested)
    {
        var current = _tray.Read();
        return current.IsSameVersion(requested)
            && current.Origin is { } currentOrigin
            && WebShellNavigationPolicy.OriginEquals(currentOrigin, origin);
    }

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

        return _page is { } page
            ? await ReadBackAsync(page)
            : settled ?? new WebShellSyncOutcome(WebShellSyncOutcomeKind.Skipped);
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

        if (_jarClearPending && _jar.IsReady)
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
        if (!page.Bridge.PageHoldsSession(page.Injected, web, now))
        {
            // Checked first: a page that lost the session signed out, whatever the tray did meanwhile.
            return await PageLeftSessionAsync(page, tray);
        }

        if (tray.Epoch != page.Epoch || tray.Revision != page.Revision)
        {
            // The tray moved on. Retiring reads the page again, so a sign-out after the read above still counts.
            return await RetireAsync(page);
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
    /// Ends a page session. While the tray is still signed in as the page's sign-in (e.g. after a cookie rotation,
    /// or an open for a newer version), the page is read afresh first so a sign-out in it is not lost: a page
    /// session of the current sign-in is never dropped without that read.
    /// </summary>
    private async Task<WebShellSyncOutcome> RetireAsync(PageSession page)
    {
        if (_tray.Read().Epoch == page.Epoch && _jar.IsReady)
        {
            IReadOnlyList<WebShellCookieDescriptor> web;
            try
            {
                web = await _jar.GetAllAsync();
            }
            catch (Exception ex)
            {
                DropPage();
                return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.ReadFailed, ex);
            }

            if (ReferenceEquals(_page, page) && !page.Bridge.PageHoldsSession(page.Injected, web, _clock()))
            {
                return await PageLeftSessionAsync(page, _tray.Read());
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

    private sealed record PageSession(
        Uri Origin,
        WebShellCookieBridge Bridge,
        long Epoch,
        long Revision,
        IReadOnlyList<StoredCookie> Injected);
}
