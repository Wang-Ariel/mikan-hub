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
    /// <summary>Cookies, epoch and revision in one atomic read.</summary>
    SessionStateSnapshot Read();

    /// <summary>
    /// Replaces the session cookies with <paramref name="sessionCookies"/> only while the session is still the one
    /// in <paramref name="read"/>; false when it changed (nothing written). Throws when the DPAPI write fails.
    /// </summary>
    Task<bool> TryPersistAsync(SessionStateSnapshot read, IReadOnlyList<StoredCookie> sessionCookies);

    /// <summary>
    /// Clears the session only while it is still the session of <paramref name="epoch"/>; false when another
    /// one was committed (nothing cleared). Throws when deleting the DPAPI file fails (nothing cleared).
    /// </summary>
    Task<bool> TryClearAsync(long epoch);
}

public enum WebShellSyncOutcomeKind
{
    /// <summary>No page session and nothing pending.</summary>
    Skipped,

    /// <summary>A page session was started (the tray cookies were injected into an empty store).</summary>
    PageStarted,

    NoChange,

    /// <summary>The page renewed session cookies; they were written to DPAPI.</summary>
    RenewedInWeb,

    /// <summary>The tray renewed session cookies; the page got them.</summary>
    PushedTrayRenewal,

    /// <summary>Both sides changed the same cookie; the tray value was kept and pushed into the page.</summary>
    Conflict,

    /// <summary>The page signed out; the DPAPI session was cleared.</summary>
    SignedOutInWeb,

    /// <summary>The tray's session ended or another one was committed: the page session was dropped.</summary>
    TraySessionEnded,

    /// <summary>The tray session changed between reading it and the conditional write: nothing was written.</summary>
    Stale,

    /// <summary>The tray has no session the page can use.</summary>
    NoTraySession,

    ReadFailed,

    /// <summary>Writing the page's renewal to DPAPI failed; it is retried by the next read-back.</summary>
    WriteFailed,

    /// <summary>The page signed out but clearing DPAPI failed; the clear stays pending and is retried.</summary>
    TrayClearFailed,

    /// <summary>Changing the page cookies failed (retried by the next read-back or open).</summary>
    PageUpdateFailed,

    /// <summary>The final read-back before exit did not finish in time.</summary>
    TimedOut,
}

public sealed record WebShellSyncOutcome(WebShellSyncOutcomeKind Kind, string? Detail = null)
{
    public static WebShellSyncOutcome Of(WebShellSyncOutcomeKind kind, Exception error) =>
        new(kind, $"{error.GetType().Name}: {error.Message}");

    /// <summary>Failures and conflicts are shown to the user; nothing is dropped silently.</summary>
    public bool NeedsUserAttention => Kind is WebShellSyncOutcomeKind.ReadFailed
        or WebShellSyncOutcomeKind.WriteFailed
        or WebShellSyncOutcomeKind.TrayClearFailed
        or WebShellSyncOutcomeKind.PageUpdateFailed
        or WebShellSyncOutcomeKind.Conflict
        or WebShellSyncOutcomeKind.NoTraySession
        or WebShellSyncOutcomeKind.TimedOut;

    /// <summary>Exit must not go ahead silently: a page renewal or sign-out may not have reached DPAPI.</summary>
    public bool BlocksExit => Kind is WebShellSyncOutcomeKind.ReadFailed
        or WebShellSyncOutcomeKind.WriteFailed
        or WebShellSyncOutcomeKind.TrayClearFailed
        or WebShellSyncOutcomeKind.Stale
        or WebShellSyncOutcomeKind.TimedOut;

    public string UserMessage => Kind switch
    {
        WebShellSyncOutcomeKind.ReadFailed => $"无法读取主界面的登录状态，本机凭据可能未同步：{Detail}",
        WebShellSyncOutcomeKind.WriteFailed => $"主界面续期的登录凭据未能保存到本机，稍后会自动重试：{Detail}",
        WebShellSyncOutcomeKind.TrayClearFailed => $"主界面已退出登录，但清除本机登录凭据失败，稍后会自动重试：{Detail}",
        WebShellSyncOutcomeKind.PageUpdateFailed => $"未能更新主界面的登录状态：{Detail}",
        WebShellSyncOutcomeKind.Conflict => "主界面与托盘同时更新了登录凭据，已保留托盘保存的凭据。如主界面提示未登录，请刷新页面。",
        WebShellSyncOutcomeKind.NoTraySession => "本机登录凭据中没有可用于主界面的会话，请重新登录 Mikan Hub。",
        WebShellSyncOutcomeKind.Stale => "登录状态在同步过程中发生了变化，本次结果未写入。",
        WebShellSyncOutcomeKind.TimedOut => "退出前未能在限定时间内确认主界面的登录状态已同步到本机。",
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

/// <summary>
/// Keeps the WebView2 page session and the tray's DPAPI session consistent. The model:
/// <list type="number">
/// <item><b>One queue.</b> Open, read-back, reset and the final read-back before exit are operations on one serial
/// queue; an operation runs only after the previous one has finished, so no read–decide–write ever interleaves
/// with another. All public members are called on one thread (the UI thread).</item>
/// <item><b>Versioned tray session.</b> The tray commits every sign-in, sign-out, expiry and server switch together
/// with a new epoch, atomically (<see cref="OrangeHubHttpClient"/>). The page session is labelled with the epoch it
/// was started from; the moment another epoch is committed, the page session is no longer valid
/// (<see cref="IsActive"/> is false) and the next operation drops it and clears the page cookies. That commit is
/// the reset: there is no window in which the new session is committed but the old page session still counts.</item>
/// <item><b>Conditional writes.</b> The tray is written only through <see cref="IWebShellTraySession.TryPersistAsync"/>
/// and <see cref="IWebShellTraySession.TryClearAsync"/>, which apply only if the tray session is still the one
/// that was read; a read-back result is never written onto a session committed after it.</item>
/// <item><b>Pending clears.</b> A failed clear of the page cookies or of DPAPI (after the page signed out) stays
/// pending and is executed again by the next operation, until it succeeds or the tray commits another session.</item>
/// <item><b>Per-cookie snapshot.</b> For every session cookie the snapshot keeps the last value of each side, so
/// each cookie is reconciled on its own (<see cref="WebShellCookieBridge.Plan"/>).</item>
/// </list>
/// The first page session of the process starts from an empty cookie store.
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
    private QueuedSync? _queuedSync;
    private Task<WebShellSyncOutcome>? _finalSync;

    public WebShellSessionSync(IWebShellCookieJar jar, IWebShellTraySession tray, Func<DateTimeOffset>? clock = null)
    {
        _jar = jar ?? throw new ArgumentNullException(nameof(jar));
        _tray = tray ?? throw new ArgumentNullException(nameof(tray));
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    /// <summary>True while a page session exists and the tray is still at the epoch it was started from.</summary>
    public bool IsActive => _page is { } page && page.Epoch == _tray.Read().Epoch;

    /// <summary>The tray epoch the current page session belongs to, if any.</summary>
    public long? PageEpoch => _page?.Epoch;

    /// <summary>A DPAPI clear after a sign-out in the page has failed and is still to be done.</summary>
    public bool HasPendingTrayClear => _trayClearPending is not null;

    /// <summary>A clear of the page cookies is still to be done.</summary>
    public bool HasPendingPageClear => _jarClearPending;

    /// <summary>
    /// Opens the page session for <paramref name="origin"/>. If the current page session belongs to the same origin
    /// and the current tray epoch, the page is read back (fresh) and kept only if that succeeds; otherwise the page
    /// cookies are cleared and the tray cookies injected. Any failure, sign-out or tray change stops the open.
    /// </summary>
    public Task<WebShellBeginResult> BeginAsync(Uri origin)
    {
        ArgumentNullException.ThrowIfNull(origin);
        return Enqueue(() => BeginCoreAsync(origin));
    }

    /// <summary>
    /// A fresh read-back of the page. A caller joins a read-back that is queued but not started yet (it will
    /// read after this call), never one that already read.
    /// </summary>
    public Task<WebShellSyncOutcome> SyncAsync()
    {
        if (_queuedSync is { Started: false } queued)
        {
            return queued.Task!;
        }

        var next = new QueuedSync();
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
        var hadPage = _page is not null;
        DropPage();
        var settled = await SettlePendingAsync();
        return settled ?? new WebShellSyncOutcome(hadPage ? WebShellSyncOutcomeKind.TraySessionEnded : WebShellSyncOutcomeKind.Skipped);
    });

    /// <summary>
    /// The last read-back before exit, queued after everything else (pending clears included), within
    /// <paramref name="timeout"/>. After a timeout, calling again waits for the same operation instead of queuing
    /// another one; after it finished, calling again runs a new one.
    /// </summary>
    public async Task<WebShellSyncOutcome> FinalSyncAsync(TimeSpan timeout)
    {
        if (_finalSync is null || _finalSync.IsCompleted)
        {
            _finalSync = Enqueue(FinalCoreAsync);
        }

        var work = _finalSync;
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

    private async Task<WebShellSyncOutcome> FinalCoreAsync()
    {
        var outcome = await SyncCoreAsync();
        // A concurrent tray commit can make one attempt stale; decide again with fresh values.
        for (var i = 0; i < 2 && outcome.Kind == WebShellSyncOutcomeKind.Stale; i++)
        {
            outcome = await SyncCoreAsync();
        }

        return outcome;
    }

    private async Task<WebShellBeginResult> BeginCoreAsync(Uri origin)
    {
        var settled = await SettlePendingAsync();
        if (settled is { NeedsUserAttention: true })
        {
            return new WebShellBeginResult(false, settled);
        }

        if (_page is { } page && WebShellNavigationPolicy.OriginEquals(page.Origin, origin))
        {
            // Same session, same origin: keep the page only if a fresh read-back confirms it.
            var readBack = await ReadBackAsync(page);
            var keep = ReferenceEquals(_page, page) && readBack.Kind is WebShellSyncOutcomeKind.NoChange
                or WebShellSyncOutcomeKind.RenewedInWeb
                or WebShellSyncOutcomeKind.PushedTrayRenewal
                or WebShellSyncOutcomeKind.Conflict;
            return new WebShellBeginResult(keep, readBack);
        }

        DropPage();
        if (!_jar.IsReady)
        {
            return new WebShellBeginResult(false, new WebShellSyncOutcome(WebShellSyncOutcomeKind.PageUpdateFailed, "WebView2 尚未启动"));
        }

        var failure = ClearPageCookies();
        if (failure is not null)
        {
            return new WebShellBeginResult(false, failure);
        }

        var tray = _tray.Read();
        var bridge = new WebShellCookieBridge(origin);
        var session = bridge.SessionCookies(tray.Cookies, _clock());
        if (session.Count == 0)
        {
            return new WebShellBeginResult(false, new WebShellSyncOutcome(WebShellSyncOutcomeKind.NoTraySession));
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
            _jarClearPending = true;
            return new WebShellBeginResult(false, WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.PageUpdateFailed, ex));
        }

        if (_tray.Read().Epoch != tray.Epoch)
        {
            // Another session was committed while injecting: these cookies must not become a page session.
            _jarClearPending = true;
            return new WebShellBeginResult(false, new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded));
        }

        _page = new PageSession(origin, bridge, tray.Epoch, bridge.InitialSnapshot(session));
        return new WebShellBeginResult(true, new WebShellSyncOutcome(WebShellSyncOutcomeKind.PageStarted, $"epoch {tray.Epoch}"));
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
    /// Runs what earlier operations left to do: drops a page session whose tray epoch is gone, retries a pending
    /// DPAPI clear (while the tray is still at the signed-out epoch) and a pending page-cookie clear.
    /// Returns a failure (the work stays pending), a note of what happened, or null.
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
                // Another session was committed: nothing of the signed-out one is left to clear.
                _trayClearPending = null;
            }
            else
            {
                try
                {
                    var cleared = await _tray.TryClearAsync(epoch);
                    _trayClearPending = null;
                    if (cleared)
                    {
                        note = new WebShellSyncOutcome(WebShellSyncOutcomeKind.SignedOutInWeb);
                    }
                }
                catch (Exception ex)
                {
                    return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.TrayClearFailed, ex);
                }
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

        // Decide with the tray as it is now, after the read; the write below is conditional on exactly this state.
        var tray = _tray.Read();
        if (tray.Epoch != page.Epoch)
        {
            DropPage();
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        var now = _clock();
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

        if (page.Bridge.SessionCookies(tray.Cookies, now).Count == 0)
        {
            // The tray session expired under the same epoch.
            DropPage();
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        var plan = page.Bridge.Plan(tray.Cookies, web, page.Snapshot, now);
        if (plan.WebSignedOut || plan.TrayCookies.Count == 0)
        {
            DropPage();
            _trayClearPending = tray.Epoch;
            try
            {
                var cleared = await _tray.TryClearAsync(tray.Epoch);
                _trayClearPending = null;
                return new WebShellSyncOutcome(cleared ? WebShellSyncOutcomeKind.SignedOutInWeb : WebShellSyncOutcomeKind.TraySessionEnded);
            }
            catch (Exception ex)
            {
                return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.TrayClearFailed, ex);
            }
        }

        if (plan.PersistToTray)
        {
            bool written;
            try
            {
                written = await _tray.TryPersistAsync(tray, plan.TrayCookies);
            }
            catch (Exception ex)
            {
                // Nothing changed on either side: the page keeps its renewal and the next read-back tries again.
                return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.WriteFailed, ex);
            }

            if (!written)
            {
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.Stale);
            }
        }

        // The tray now holds every resolved value; the page holds them except where an update is still to come,
        // which records what the page holds now so a failed push is retried in the tray's favour.
        foreach (var (key, value) in plan.Resolved)
        {
            var update = plan.WebUpdates.FirstOrDefault(u => u.Key == key);
            page.Snapshot[key] = new WebShellCookieSides(value, update is null ? value : update.Current);
        }

        if (plan.WebUpdates.Count > 0 && _tray.Read().Epoch != page.Epoch)
        {
            DropPage();
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySessionEnded);
        }

        foreach (var update in plan.WebUpdates)
        {
            try
            {
                if (update.Value is { } value)
                {
                    _jar.Set(page.Bridge.ToDescriptor(value));
                }
                else if (update.Existing is { } existing)
                {
                    _jar.Delete(existing);
                }
            }
            catch (Exception ex)
            {
                // Cookies pushed so far are recorded; this one and the rest are pushed again next time.
                return WebShellSyncOutcome.Of(WebShellSyncOutcomeKind.PageUpdateFailed, ex);
            }

            page.Snapshot[update.Key] = new WebShellCookieSides(update.Value, update.Value);
        }

        foreach (var key in plan.Resolved.Where(r => r.Value is null).Select(r => r.Key))
        {
            page.Snapshot.Remove(key);
        }

        if (plan.Conflicts.Count > 0)
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.Conflict, string.Join(", ", plan.Conflicts.Select(k => k.Name)));
        }

        return new WebShellSyncOutcome(
            plan.PersistToTray ? WebShellSyncOutcomeKind.RenewedInWeb
            : plan.WebUpdates.Count > 0 ? WebShellSyncOutcomeKind.PushedTrayRenewal
            : WebShellSyncOutcomeKind.NoChange);
    }

    private void DropPage()
    {
        if (_page is not null)
        {
            _page = null;
            _jarClearPending = true;
        }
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

    private sealed class QueuedSync
    {
        public bool Started { get; set; }

        public Task<WebShellSyncOutcome>? Task { get; set; }
    }

    private sealed record PageSession(
        Uri Origin,
        WebShellCookieBridge Bridge,
        long Epoch,
        Dictionary<WebShellCookieKey, WebShellCookieSides> Snapshot);
}
