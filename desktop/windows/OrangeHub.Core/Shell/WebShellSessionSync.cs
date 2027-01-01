using OrangeHub.Core.Security;

namespace OrangeHub.Core.Shell;

/// <summary>The WebView2 cookie store, as seen by <see cref="WebShellSessionSync"/>.</summary>
public interface IWebShellCookieJar
{
    Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync();

    void Set(WebShellCookieDescriptor cookie);

    void Delete(WebShellCookieDescriptor cookie);

    void DeleteAll();
}

/// <summary>The tray's DPAPI-backed session, as seen by <see cref="WebShellSessionSync"/>.</summary>
public interface IWebShellTraySession
{
    IReadOnlyList<StoredCookie> Current();

    /// <summary>Persists renewed cookies through DPAPI; throws when that fails.</summary>
    void Persist(IReadOnlyList<StoredCookie> cookies);

    /// <summary>Clears the DPAPI session; throws when that fails.</summary>
    void Clear();
}

public enum WebShellSyncOutcomeKind
{
    /// <summary>No page session is active (not opened yet, or reset).</summary>
    Skipped,

    /// <summary>The session was reset or replaced while this read-back was running; its result was discarded.</summary>
    Stale,

    NoChange,

    /// <summary>The page renewed the session; it was written to DPAPI.</summary>
    RenewedInWeb,

    /// <summary>The tray renewed the session; the page got the tray cookies.</summary>
    PushedTrayRenewal,

    /// <summary>Both sides changed; the tray value was kept and pushed into the page.</summary>
    Conflict,

    /// <summary>The page signed out; DPAPI was cleared and the page session is inactive.</summary>
    SignedOutInWeb,

    /// <summary>The tray has no session any more while the page had one: the window must be reset.</summary>
    TraySignedOut,

    /// <summary>Reading WebView2 cookies failed.</summary>
    ReadFailed,

    /// <summary>Writing or clearing DPAPI failed.</summary>
    WriteFailed,

    /// <summary>The final read-back before exit did not finish in time.</summary>
    TimedOut,
}

public sealed record WebShellSyncOutcome(WebShellSyncOutcomeKind Kind, string? Detail = null)
{
    /// <summary>Failures and conflicts are shown to the user; nothing is dropped silently.</summary>
    public bool NeedsUserAttention => Kind is WebShellSyncOutcomeKind.ReadFailed
        or WebShellSyncOutcomeKind.WriteFailed
        or WebShellSyncOutcomeKind.Conflict
        or WebShellSyncOutcomeKind.TimedOut;

    public string UserMessage => Kind switch
    {
        WebShellSyncOutcomeKind.ReadFailed => $"无法读取主界面的登录状态，本机凭据可能未同步：{Detail}",
        WebShellSyncOutcomeKind.WriteFailed => $"主界面的登录状态未能保存到本机：{Detail}",
        WebShellSyncOutcomeKind.Conflict => "主界面与托盘同时更新了登录凭据，已保留托盘保存的凭据。如主界面提示未登录，请刷新页面。",
        WebShellSyncOutcomeKind.TimedOut => "退出前未能在限定时间内确认主界面的登录状态已同步到本机。",
        _ => string.Empty,
    };
}

/// <summary>
/// Keeps the WebView2 page session and the tray's DPAPI session consistent (review W02, W07, W09, W10).
/// <list type="bullet">
/// <item>Every page session has a generation. <see cref="Reset"/> (tray sign-out, new sign-in, server change)
/// ends it at once; a read-back that started earlier is discarded as <see cref="WebShellSyncOutcomeKind.Stale"/>
/// and can no longer clear the new session.</item>
/// <item>Read-backs run one at a time; a caller during a running one joins it.</item>
/// <item>A last-synced snapshot tells who renewed: the page (persist), the tray (push into the page) or both
/// (conflict, the tray wins and the user is told).</item>
/// <item>Opening the window again first reads the page back, so a renewal made in the page is kept
/// instead of being overwritten by the tray's older value.</item>
/// <item>The first page session of the process starts from an empty cookie store.</item>
/// </list>
/// </summary>
public sealed class WebShellSessionSync
{
    private readonly IWebShellCookieJar _jar;
    private readonly IWebShellTraySession _tray;
    private readonly Func<DateTimeOffset> _clock;
    private WebShellCookieBridge? _bridge;
    private Uri? _origin;
    private IReadOnlyList<StoredCookie>? _lastSynced;
    private Task<WebShellSyncOutcome>? _inFlight;
    private bool _storeCleared;

    public WebShellSessionSync(IWebShellCookieJar jar, IWebShellTraySession tray, Func<DateTimeOffset>? clock = null)
    {
        _jar = jar ?? throw new ArgumentNullException(nameof(jar));
        _tray = tray ?? throw new ArgumentNullException(nameof(tray));
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    public bool IsActive { get; private set; }

    public int Generation { get; private set; }

    public WebShellCookieBridge? Bridge => _bridge;

    /// <summary>
    /// Starts (or refreshes) the page session for <paramref name="origin"/> and injects the tray's session
    /// cookies. Throws when the tray has no cookie the page can use.
    /// </summary>
    public async Task BeginAsync(Uri origin)
    {
        ArgumentNullException.ThrowIfNull(origin);
        var sameOrigin = _origin is not null && WebShellNavigationPolicy.OriginEquals(_origin, origin);
        if (IsActive && sameOrigin)
        {
            var outcome = await SyncAsync();
            if (outcome.Kind is WebShellSyncOutcomeKind.SignedOutInWeb or WebShellSyncOutcomeKind.TraySignedOut)
            {
                throw new InvalidOperationException("主界面已退出登录，请先重新登录 Mikan Hub。");
            }
        }

        if (!_storeCleared || !sameOrigin)
        {
            _jar.DeleteAll();
            _storeCleared = true;
        }

        var bridge = new WebShellCookieBridge(origin);
        var inject = bridge.ToWebViewCookies(_tray.Current(), _clock());
        if (inject.Count == 0)
        {
            throw new InvalidOperationException("本机登录凭据中没有可用于主界面的会话，请重新登录 Mikan Hub。");
        }

        foreach (var cookie in inject)
        {
            _jar.Set(cookie);
        }

        _bridge = bridge;
        _origin = origin;
        _lastSynced = bridge.SessionCookies(_tray.Current(), _clock());
        Generation++;
        IsActive = true;
    }

    /// <summary>Ends the page session now and clears the page cookies.</summary>
    public void Reset()
    {
        Generation++;
        IsActive = false;
        _lastSynced = null;
        _jar.DeleteAll();
        _storeCleared = true;
    }

    /// <summary>Reads the page cookies back and reconciles them with the tray (joins a running read-back).</summary>
    public Task<WebShellSyncOutcome> SyncAsync()
    {
        if (_inFlight is { IsCompleted: false } running)
        {
            return running;
        }

        _inFlight = SyncCoreAsync();
        return _inFlight;
    }

    /// <summary>
    /// The last read-back before exit: waits for a running one, then runs a fresh one, within
    /// <paramref name="timeout"/>.
    /// </summary>
    public async Task<WebShellSyncOutcome> FinalSyncAsync(TimeSpan timeout)
    {
        var work = FinalSyncCoreAsync();
        var finished = await Task.WhenAny(work, Task.Delay(timeout));
        return finished == work ? await work : new WebShellSyncOutcome(WebShellSyncOutcomeKind.TimedOut);
    }

    private async Task<WebShellSyncOutcome> FinalSyncCoreAsync()
    {
        if (_inFlight is { IsCompleted: false } running)
        {
            await running;
        }

        return await SyncAsync();
    }

    private async Task<WebShellSyncOutcome> SyncCoreAsync()
    {
        var bridge = _bridge;
        if (!IsActive || bridge is null)
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.Skipped);
        }

        var generation = Generation;
        IReadOnlyList<WebShellCookieDescriptor> web;
        try
        {
            web = await _jar.GetAllAsync();
        }
        catch (Exception ex)
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.ReadFailed, $"{ex.GetType().Name}: {ex.Message}");
        }

        if (generation != Generation || !IsActive)
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.Stale);
        }

        var now = _clock();
        foreach (var foreign in bridge.SelectCookiesOutsideOrigin(web, now))
        {
            _jar.Delete(foreign);
        }

        var session = _tray.Current();
        if (bridge.SessionCookies(session, now).Count == 0)
        {
            return new WebShellSyncOutcome(WebShellSyncOutcomeKind.TraySignedOut);
        }

        var decision = bridge.Reconcile(session, web, _lastSynced, now);
        switch (decision.Kind)
        {
            case WebShellCookieSyncKind.SignedOutInWeb:
                IsActive = false;
                Generation++;
                _lastSynced = null;
                try
                {
                    _tray.Clear();
                }
                catch (Exception ex)
                {
                    return new WebShellSyncOutcome(WebShellSyncOutcomeKind.WriteFailed, $"{ex.GetType().Name}: {ex.Message}");
                }

                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.SignedOutInWeb);

            case WebShellCookieSyncKind.Renewed:
                try
                {
                    _tray.Persist(decision.CookiesToPersist);
                }
                catch (Exception ex)
                {
                    return new WebShellSyncOutcome(WebShellSyncOutcomeKind.WriteFailed, $"{ex.GetType().Name}: {ex.Message}");
                }

                Push(bridge, decision.CookiesToPushToWeb);
                _lastSynced = decision.Agreed;
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.RenewedInWeb);

            case WebShellCookieSyncKind.TrayRenewed:
                Push(bridge, decision.CookiesToPushToWeb);
                _lastSynced = decision.Agreed;
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.PushedTrayRenewal);

            case WebShellCookieSyncKind.Conflict:
                Push(bridge, decision.CookiesToPushToWeb);
                _lastSynced = decision.Agreed;
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.Conflict);

            default:
                _lastSynced = decision.Agreed ?? _lastSynced;
                return new WebShellSyncOutcome(WebShellSyncOutcomeKind.NoChange);
        }
    }

    private void Push(WebShellCookieBridge bridge, IReadOnlyList<StoredCookie>? cookies)
    {
        if (cookies is null)
        {
            return;
        }

        foreach (var cookie in bridge.ToWebViewCookies(cookies, _clock()))
        {
            _jar.Set(cookie);
        }
    }
}
