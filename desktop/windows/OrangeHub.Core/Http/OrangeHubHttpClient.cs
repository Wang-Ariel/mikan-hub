using System.Net;
using System.Net.Http.Headers;
using OrangeHub.Core.Config;
using OrangeHub.Core.Security;

namespace OrangeHub.Core.Http;

/// <summary>
/// The tray session as published by <see cref="OrangeHubHttpClient"/>: an immutable value, replaced as a whole
/// at every commit, so it can be read from any thread without a lock.
/// <see cref="Epoch"/> changes whenever who is signed in may change (sign-in, the start of a sign-out, the
/// end of a sign-out, expiry, server switch, restore). <see cref="Revision"/> changes whenever the session
/// cookies change, including a rotation by the server; every epoch change is also a revision change.
/// <see cref="Cookies"/> is empty while no confirmed session exists (also during a sign-out).
/// </summary>
public sealed record SessionStateSnapshot(long Epoch, long Revision, Uri? BaseUri, IReadOnlyList<StoredCookie> Cookies)
{
    public static readonly SessionStateSnapshot None = new(-1, -1, null, Array.Empty<StoredCookie>());

    /// <summary>scheme://host:port/ of the server, or null.</summary>
    public Uri? Origin => BaseUri is null ? null : new Uri(BaseUri.GetLeftPart(UriPartial.Authority) + "/");

    public bool IsSameVersion(SessionStateSnapshot other) =>
        other is not null && Epoch == other.Epoch && Revision == other.Revision;

    public SessionVersion Version => new(Epoch, Revision);
}

/// <summary>
/// The credentials a request was sent with: who was signed in (<see cref="Epoch"/>) and which sign-in cookies
/// (<see cref="Revision"/>; a rotation or an adopted renewal is a new revision of the same epoch).
/// </summary>
public readonly record struct SessionVersion(long Epoch, long Revision);

/// <summary>
/// Identity verification was abandoned because the tray session or server it was bound to is no longer current;
/// no request was sent.
/// </summary>
public sealed class SessionChangedException : InvalidOperationException
{
    public SessionChangedException(string message) : base(message)
    {
    }
}

/// <summary>A sign-out in progress: the session of <see cref="Epoch"/> is no longer usable locally.</summary>
public sealed record SignOutTicket(long Epoch, bool HadSession);

/// <summary>What a 401 did: nothing when the request belonged to a session that is no longer current.</summary>
public sealed record UnauthorizedHandling(bool Invalidated, string? CleanupWarning);

/// <summary>
/// The tray's HTTP client and the owner of its session. Every change of the session — the cookie container,
/// who is signed in, the server — happens under one lock, together with the epoch/revision bump and the
/// publication of a new <see cref="SessionStateSnapshot"/>. Cookies are handled here and not by the
/// handler (<c>UseCookies = false</c>): a response's Set-Cookie is applied to the container in the same
/// critical section that bumps the revision, and only if the session it was sent for is still current.
/// </summary>
public sealed class OrangeHubHttpClient : IDisposable
{
    private readonly ISessionStore _sessionStore;
    private readonly object _sync = new();
    private readonly HttpClient _httpClient;
    private CookieContainer _cookieContainer;
    private Uri? _baseUri;
    private string? _userDisplayName;
    private bool _hasConfirmedSession;
    private SessionLoadStatus _lastSessionLoadStatus = SessionLoadStatus.NotFound;
    private string? _lastSessionLoadError;
    private bool _disposed;
    private long _sessionEpoch;
    private long _sessionRevision;
    private string _contentFingerprint = string.Empty;
    private SignOutTicket? _signingOut;

    /// <summary>
    /// The DPAPI file of a session that has ended still has to be deleted (the delete failed); cleared by a later
    /// successful delete or by a new session being saved over it (review R5-06).
    /// </summary>
    private Exception? _pendingStoreClear;
    private HashSet<string> _credentialNames = new(StringComparer.Ordinal);
    private SessionStateSnapshot _published = SessionStateSnapshot.None;

    /// <summary>The cookies family-hub uses for a sign-in (see ARCHITECTURE 4.2).</summary>
    public static readonly IReadOnlyCollection<string> AuthCookieNames = new[] { "access_token", "refresh_token" };

    private static readonly HttpRequestOptionsKey<SessionVersion> SessionVersionOption = new("OrangeHub.SessionVersion");

    public TimeSpan DefaultRequestTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public TimeSpan TransferTimeout { get; set; } = TimeSpan.FromMinutes(10);

    public event Action<string>? NonFatalWarning;

    /// <summary>
    /// A response of the current session removed its sign-in cookie: the session was ended locally (new epoch,
    /// DPAPI cleared). The argument is a cleanup warning when deleting the DPAPI file failed.
    /// </summary>
    public event Action<string?>? SessionEndedByServer;

    public OrangeHubHttpClient(ISessionStore sessionStore, string? initialServerUrl = null)
    {
        _sessionStore = sessionStore ?? throw new ArgumentNullException(nameof(sessionStore));
        _cookieContainer = new CookieContainer();
        _httpClient = CreateHttpClient(CreateHandler());
        lock (_sync)
        {
            PublishLocked();
        }

        if (!string.IsNullOrWhiteSpace(initialServerUrl))
        {
            SetServerUrl(initialServerUrl, clearCookiesIfChanged: false);
        }

        RestoreSavedSession();
    }

    public Uri? BaseUri
    {
        get { lock (_sync) return _baseUri; }
    }

    public string? ServerUrl
    {
        get { lock (_sync) return _baseUri?.ToString().TrimEnd('/'); }
    }

    public string? UserDisplayName
    {
        get { lock (_sync) return _userDisplayName; }
    }

    public SessionLoadStatus LastSessionLoadStatus
    {
        get { lock (_sync) return _lastSessionLoadStatus; }
    }

    public string? LastSessionLoadError
    {
        get { lock (_sync) return _lastSessionLoadError; }
    }

    /// <summary>
    /// True only when a confirmed authenticated session (restored from DPAPI or approved via auth poll)
    /// has an unexpired sign-in cookie. Reads the published snapshot: never waits for a DPAPI write.
    /// </summary>
    public bool HasSessionCookies
    {
        get
        {
            var now = DateTimeOffset.UtcNow;
            return Volatile.Read(ref _published).Cookies.Any(c => c.ExpiresUtc is not { } exp || exp > now);
        }
    }

    /// <summary>The credentials a request was sent with (set by <see cref="SendAsync"/>), if any.</summary>
    public static SessionVersion? SessionVersionOf(HttpRequestMessage? request) =>
        request is not null && request.Options.TryGetValue(SessionVersionOption, out var version) ? version : null;

    /// <summary>The session epoch a request was sent with (set by <see cref="SendAsync"/>), if any.</summary>
    public static long? SessionEpochOf(HttpRequestMessage? request) => SessionVersionOf(request)?.Epoch;

    /// <summary>True while <paramref name="ticket"/> is the sign-out in progress and nothing was committed since.</summary>
    public bool IsCurrentSignOut(SignOutTicket ticket)
    {
        lock (_sync) return ReferenceEquals(_signingOut, ticket) && _sessionEpoch == ticket.Epoch;
    }

    /// <summary>True while a sign-out has started and not finished.</summary>
    public bool IsSigningOut
    {
        get { lock (_sync) return _signingOut is not null; }
    }

    /// <summary>
    /// True when the underlying CookieContainer currently holds any active cookie for BaseUri
    /// (used internally by DesktopAuthClient right after verifying status == "approved").
    /// </summary>
    internal bool HasAnyCookiesForBaseUri
    {
        get
        {
            lock (_sync)
            {
                if (_baseUri is null) return false;
                return CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Count > 0;
            }
        }
    }

    /// <summary>The last published session (epoch, revision, server, cookies); lock-free.</summary>
    public SessionStateSnapshot GetSessionState() => Volatile.Read(ref _published);

    public IReadOnlyList<StoredCookie> GetCurrentCookiesSnapshot() => GetSessionState().Cookies;

    public void SetServerUrl(string rawUrl, bool clearCookiesIfChanged = true)
    {
        var normalized = AppConfig.NormalizeServerUrl(rawUrl);
        var nextUri = new Uri(normalized + "/");

        lock (_sync)
        {
            var changed = _baseUri is not null &&
                          !string.Equals(_baseUri.GetLeftPart(UriPartial.Authority),
                              nextUri.GetLeftPart(UriPartial.Authority),
                              StringComparison.OrdinalIgnoreCase);
            var first = _baseUri is null;

            _baseUri = nextUri;
            if (!changed)
            {
                if (first)
                {
                    PublishLocked();
                }

                return;
            }

            // Another server is another session, whether or not the old cookies are cleared.
            BumpEpochLocked();
            try
            {
                if (clearCookiesIfChanged)
                {
                    _cookieContainer = new CookieContainer();
                    _userDisplayName = null;
                    _hasConfirmedSession = false;
                    _credentialNames.Clear();
                    ClearStoreOrRecordLocked();
                }
            }
            finally
            {
                PublishLocked();
            }
        }
    }

    public SessionLoadResult RestoreSavedSession()
    {
        var loadResult = _sessionStore.LoadDetailed();
        lock (_sync)
        {
            _lastSessionLoadStatus = loadResult.Status;
            _lastSessionLoadError = loadResult.ErrorMessage;
        }

        if (loadResult.Status != SessionLoadStatus.Loaded ||
            loadResult.Session is null ||
            string.IsNullOrWhiteSpace(loadResult.Session.ServerUrl) ||
            loadResult.Session.Cookies.Count == 0)
        {
            return loadResult;
        }

        var saved = loadResult.Session;
        Uri savedUri;
        try
        {
            savedUri = new Uri(AppConfig.NormalizeServerUrl(saved.ServerUrl) + "/");
        }
        catch (Exception ex)
        {
            var err = new SessionLoadResult(SessionLoadStatus.CorruptedOrUnreadable, null, $"本地登录配置中的服务器地址无效：{ex.Message}");
            lock (_sync)
            {
                _lastSessionLoadStatus = err.Status;
                _lastSessionLoadError = err.ErrorMessage;
            }
            return err;
        }

        lock (_sync)
        {
            if (_baseUri is not null &&
                !string.Equals(_baseUri.GetLeftPart(UriPartial.Authority),
                    savedUri.GetLeftPart(UriPartial.Authority),
                    StringComparison.OrdinalIgnoreCase))
            {
                return new SessionLoadResult(SessionLoadStatus.NotFound, null);
            }

            if (_signingOut is not null)
            {
                return new SessionLoadResult(SessionLoadStatus.NotFound, null);
            }

            _baseUri ??= savedUri;
            CookieSnapshotHelper.ApplyCookies(_cookieContainer, _baseUri, saved.Cookies);
            _userDisplayName = saved.UserDisplayName;
            RecordCredentialsLocked();
            _hasConfirmedSession = IsSignedInLocked(requireConfirmed: false);
            BumpEpochLocked();
            PublishLocked();
            return loadResult;
        }
    }

    /// <summary>
    /// Marks the current CookieContainer session as confirmed (after explicit business approval)
    /// and persists encrypted cookies via DPAPI.
    /// </summary>
    public void ConfirmAndPersistSession(string? userDisplayName = null)
    {
        lock (_sync)
        {
            ThrowIfSigningOutLocked();
            if (_baseUri is null) return;
            var cookies = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
            if (cookies.Count == 0)
            {
                throw new InvalidOperationException("未检测到可保存的登录 Cookie");
            }

            if (!string.IsNullOrWhiteSpace(userDisplayName))
            {
                _userDisplayName = userDisplayName;
            }

            var snapshot = new StoredSession(
                ServerUrl: _baseUri.ToString().TrimEnd('/'),
                Cookies: cookies,
                UserDisplayName: _userDisplayName,
                SavedAtUtc: DateTimeOffset.UtcNow);
            _sessionStore.Save(snapshot);
            _pendingStoreClear = null;
            RecordCredentialsLocked();
            _hasConfirmedSession = true;
            _lastSessionLoadStatus = SessionLoadStatus.Loaded;
            _lastSessionLoadError = null;
            BumpEpochLocked();
            PublishLocked();
        }
    }

    /// <summary>
    /// Atomically persists freshly issued cookies via DPAPI BEFORE swapping the active CookieContainer,
    /// so any disk/DPAPI save failure leaves the existing in-memory session completely untouched.
    /// A sign-in is committed together with a new epoch.
    /// </summary>
    public void ReplaceAndPersistSessionCookies(IReadOnlyList<StoredCookie> freshCookies, string? userDisplayName = null)
    {
        ArgumentNullException.ThrowIfNull(freshCookies);
        if (freshCookies.Count == 0)
        {
            throw new InvalidOperationException("未检测到可保存的新登录 Cookie");
        }

        lock (_sync)
        {
            ThrowIfSigningOutLocked();
            if (_baseUri is null)
            {
                throw new InvalidOperationException("尚未配置 Mikan Hub 服务器地址");
            }

            var nextContainer = new CookieContainer();
            CookieSnapshotHelper.ApplyCookies(nextContainer, _baseUri, freshCookies);
            var applied = CookieSnapshotHelper.ExtractCookies(nextContainer, _baseUri);
            if (applied.Count == 0)
            {
                throw new InvalidOperationException("服务器下发的登录 Cookie 无效或已过期");
            }

            var nextUser = string.IsNullOrWhiteSpace(userDisplayName) ? null : userDisplayName;
            var snapshot = new StoredSession(
                ServerUrl: _baseUri.ToString().TrimEnd('/'),
                Cookies: applied,
                UserDisplayName: nextUser,
                SavedAtUtc: DateTimeOffset.UtcNow);

            // Persist FIRST — if Save throws, active in-memory session remains intact
            _sessionStore.Save(snapshot);
            _pendingStoreClear = null;

            _cookieContainer = nextContainer;
            _userDisplayName = nextUser;
            RecordCredentialsLocked();
            _hasConfirmedSession = true;
            _lastSessionLoadStatus = SessionLoadStatus.Loaded;
            _lastSessionLoadError = null;
            BumpEpochLocked();
            PublishLocked();
        }
    }

    /// <summary>
    /// Starts a sign-out: the session becomes unusable locally at once (no cookies published, a new epoch) and the
    /// DPAPI file is deleted before anything waits for the server, so quitting or a crash during the remote revoke
    /// can no longer restore it. The container keeps the cookies for the remote revoke. No sign-in can be
    /// committed until <see cref="EndSignOut"/>. Calling it again during the same sign-out returns the same ticket.
    /// </summary>
    public SignOutTicket BeginSignOut()
    {
        lock (_sync)
        {
            if (_signingOut is { } running)
            {
                return running;
            }

            var hadSession = IsSignedInLocked(requireConfirmed: true);
            _hasConfirmedSession = false;
            BumpEpochLocked();
            _signingOut = new SignOutTicket(_sessionEpoch, hadSession);
            PublishLocked();
            try
            {
                _sessionStore.Clear();
                _pendingStoreClear = null;
            }
            catch (Exception ex)
            {
                // Owed until deleted: retried by EndSignOut and checked by exit (RetryPendingStoreClear).
                _pendingStoreClear = ex;
            }

            return _signingOut;
        }
    }

    /// <summary>
    /// Ends the sign-out of <paramref name="ticket"/>: clears memory and makes sure the DPAPI file is gone. False
    /// when the ticket is not the sign-out in progress (nothing is touched). Throws when deleting the DPAPI file
    /// still fails; memory is cleared either way.
    /// </summary>
    public bool EndSignOut(SignOutTicket ticket)
    {
        ArgumentNullException.ThrowIfNull(ticket);
        lock (_sync)
        {
            if (!ReferenceEquals(_signingOut, ticket) || _sessionEpoch != ticket.Epoch)
            {
                return false;
            }

            _cookieContainer = new CookieContainer();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            _signingOut = null;
            _credentialNames.Clear();
            BumpEpochLocked();
            PublishLocked();
            ClearStoreOrRecordLocked();
            return true;
        }
    }

    /// <summary>
    /// Clears the session (the DPAPI file first, then memory) only while it is still the session of
    /// <paramref name="expectedEpoch"/> (who is signed in; a cookie rotation does not matter). Returns the new
    /// epoch, or null, changing nothing, when another session was committed since. Throws when deleting the
    /// DPAPI file fails, leaving the session untouched so a retry clears again.
    /// </summary>
    public long? TryClearSession(long expectedEpoch)
    {
        lock (_sync)
        {
            if (_sessionEpoch != expectedEpoch)
            {
                return null;
            }

            _sessionStore.Clear();
            _cookieContainer = new CookieContainer();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            _signingOut = null;
            _credentialNames.Clear();
            BumpEpochLocked();
            PublishLocked();
            return _sessionEpoch;
        }
    }

    /// <summary>
    /// Writes a renewal of the sign-in cookies made in the main window back to DPAPI (persisting first), but only
    /// while the tray is still at <paramref name="expected"/> (same epoch and revision) and not signing out. Each
    /// renewed cookie replaces the stored cookie of the same name and path. Returns the published state after
    /// the write, or null (nothing written) when the session changed. Throws when the DPAPI write fails.
    /// The caller has verified that the renewed cookies sign in the same user (<see cref="IdentifyUserAsync"/>).
    /// </summary>
    public SessionStateSnapshot? TryRenewSession(SessionStateSnapshot expected, IReadOnlyList<StoredCookie> renewed)
    {
        ArgumentNullException.ThrowIfNull(expected);
        ArgumentNullException.ThrowIfNull(renewed);
        lock (_sync)
        {
            if (_sessionEpoch != expected.Epoch || _sessionRevision != expected.Revision
                || _signingOut is not null || !_hasConfirmedSession || _baseUri is null || renewed.Count == 0)
            {
                return null;
            }

            var next = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri)
                .Where(c => !renewed.Any(r => r.Name == c.Name && r.Path == c.Path))
                .Concat(renewed)
                .ToList();
            var nextContainer = new CookieContainer();
            CookieSnapshotHelper.ApplyCookies(nextContainer, _baseUri, next);
            var applied = CookieSnapshotHelper.ExtractCookies(nextContainer, _baseUri);
            _sessionStore.Save(new StoredSession(
                ServerUrl: _baseUri.ToString().TrimEnd('/'),
                Cookies: applied,
                UserDisplayName: _userDisplayName,
                SavedAtUtc: DateTimeOffset.UtcNow));
            _cookieContainer = nextContainer;
            RecordContentLocked();
            PublishLocked();
            return _published;
        }
    }

    /// <summary>
    /// Asks the server that issued the page's sign-in who <paramref name="cookies"/> sign in (GET /api/family/me,
    /// isolated from the tray's cookies). The check is bound to the page session it belongs to (review R5-01): it
    /// is sent only while the tray is still signed in as <paramref name="expectedEpoch"/> on
    /// <paramref name="origin"/>, and its address is built from <paramref name="origin"/> (captured when the page
    /// session started), never from the current server setting, so the cookies can only go to the server that
    /// issued them. Throws <see cref="SessionChangedException"/>, sending nothing, when that session is over.
    /// <para>
    /// The answer follows family-hub's contract (server.js, /api/family/me; review R5-02): <c>authenticated:false</c>
    /// (or a 401) is "nobody" (null); <c>authenticated:true</c> with a non-empty string <c>user.id</c> is that user.
    /// Anything else — a missing or non-boolean <c>authenticated</c>, a missing <c>user</c>, an <c>id</c> that is
    /// null, a number, an object or empty — cannot tell and throws, like network errors, so it is never taken as
    /// evidence of the same user.
    /// </para>
    /// </summary>
    public async Task<string?> IdentifyUserAsync(long expectedEpoch, Uri origin, IReadOnlyList<StoredCookie> cookies, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(origin);
        ArgumentNullException.ThrowIfNull(cookies);
        var authority = origin.GetLeftPart(UriPartial.Authority);
        lock (_sync)
        {
            if (_sessionEpoch != expectedEpoch || _signingOut is not null || _baseUri is null
                || !string.Equals(_baseUri.GetLeftPart(UriPartial.Authority), authority, StringComparison.OrdinalIgnoreCase))
            {
                throw new SessionChangedException("主界面的登录会话已结束或服务器已切换，已放弃核验。");
            }
        }

        using var req = new HttpRequestMessage(HttpMethod.Get, new Uri(new Uri(authority + "/"), "api/family/me"));
        req.Headers.TryAddWithoutValidation("Cookie", string.Join("; ", cookies.Select(c => $"{c.Name}={c.Value}")));
        using var resp = await SendIsolatedAsync(req, ct: ct).ConfigureAwait(false);
        if (resp.StatusCode == HttpStatusCode.Unauthorized)
        {
            return null;
        }

        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        using var doc = System.Text.Json.JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
        return ParseIdentity(doc.RootElement);
    }

    /// <summary>The user id of a /api/family/me answer, null for nobody; throws when the answer cannot tell.</summary>
    internal static string? ParseIdentity(System.Text.Json.JsonElement root)
    {
        if (root.ValueKind == System.Text.Json.JsonValueKind.Object && root.TryGetProperty("authenticated", out var auth))
        {
            if (auth.ValueKind == System.Text.Json.JsonValueKind.False)
            {
                return null;
            }

            if (auth.ValueKind == System.Text.Json.JsonValueKind.True
                && root.TryGetProperty("user", out var user) && user.ValueKind == System.Text.Json.JsonValueKind.Object
                && user.TryGetProperty("id", out var id) && id.ValueKind == System.Text.Json.JsonValueKind.String
                && id.GetString() is { } value && !string.IsNullOrWhiteSpace(value))
            {
                return value;
            }
        }

        throw new InvalidOperationException("服务器返回的登录信息不完整，无法确认是哪个账号。");
    }

    /// <summary>
    /// Sends a request without touching or reading the active CookieContainer (used by PKCE auth
    /// start/poll so re-login handshakes never rely on stale cookies or corrupt an active session).
    /// </summary>
    internal async Task<HttpResponseMessage> SendIsolatedAsync(
        HttpRequestMessage request,
        TimeSpan? timeout = null,
        CancellationToken ct = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);

        using var handler = new SocketsHttpHandler
        {
            UseCookies = false,
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
            ConnectTimeout = TimeSpan.FromSeconds(15)
        };
        using var client = new HttpClient(handler, disposeHandler: false)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
        client.DefaultRequestHeaders.UserAgent.Clear();
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("MikanHubWindows", "0.1.0"));
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        var effectiveTimeout = timeout ?? DefaultRequestTimeout;
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (effectiveTimeout != Timeout.InfiniteTimeSpan)
        {
            timeoutCts.CancelAfter(effectiveTimeout);
        }

        return await client.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeoutCts.Token).ConfigureAwait(false);
    }

    public void PersistSession(string? userDisplayName = null) => ConfirmAndPersistSession(userDisplayName);

    /// <summary>
    /// Clears any unconfirmed cookies received during an incomplete or failed auth handshake
    /// without touching confirmed session storage.
    /// </summary>
    internal void ClearUnconfirmedCookies()
    {
        lock (_sync)
        {
            if (_hasConfirmedSession) return;
            _cookieContainer = new CookieContainer();
            RecordContentLocked();
            PublishLocked();
        }
    }

    /// <summary>
    /// Clears in-memory cookies and deletes the persisted DPAPI session file.
    /// Propagates IO/permission failures so logout callers never falsely report success.
    /// </summary>
    public void ClearSession()
    {
        lock (_sync)
        {
            _cookieContainer = new CookieContainer();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            _signingOut = null;
            _credentialNames.Clear();
            BumpEpochLocked();
            PublishLocked();
            ClearStoreOrRecordLocked();
        }
    }

    /// <summary>
    /// Invalidates the local session upon a 401 to a request sent with the credentials <paramref name="used"/>, so
    /// all UI entry points switch to unauthenticated state. Only the credentials the request used are judged: a 401
    /// of a request of an earlier session (late response after a new sign-in, or after a sign-out) or of earlier
    /// cookies of the same sign-in (before a rotation or an adopted renewal, review R5-03) changes nothing; the
    /// current cookies decide on their own next request. Returns whether the session was invalidated and a cleanup
    /// warning if deleting the DPAPI file failed.
    /// </summary>
    public UnauthorizedHandling InvalidateSessionOnUnauthorized(SessionVersion? used)
    {
        lock (_sync)
        {
            if (used is not { } version || !IsCurrentVersionLocked(version) || _signingOut is not null)
            {
                return new UnauthorizedHandling(false, null);
            }

            return new UnauthorizedHandling(true, EndSessionLocked("登录已失效，但清理本地过期凭据文件失败"));
        }
    }

    /// <summary>Ends the current session locally (new epoch, published) and deletes the DPAPI file.</summary>
    private string? EndSessionLocked(string warningPrefix)
    {
        _cookieContainer = new CookieContainer();
        _userDisplayName = null;
        _hasConfirmedSession = false;
        _credentialNames.Clear();
        BumpEpochLocked();
        PublishLocked();
        try
        {
            ClearStoreOrRecordLocked();
            return null;
        }
        catch (Exception ex)
        {
            return $"{warningPrefix}：{ex.Message}";
        }
    }

    /// <summary>Deletes the DPAPI file of the session that just ended; a failure is owed and rethrown.</summary>
    private void ClearStoreOrRecordLocked()
    {
        try
        {
            _sessionStore.Clear();
            _pendingStoreClear = null;
        }
        catch (Exception ex)
        {
            _pendingStoreClear = ex;
            throw;
        }
    }

    /// <summary>True while the DPAPI file of an ended session could not be deleted yet (review R5-06).</summary>
    public bool HasPendingStoreClear
    {
        get { lock (_sync) return _pendingStoreClear is not null; }
    }

    /// <summary>
    /// Deletes the DPAPI file of an ended session whose delete failed before (a sign-out, an expiry). Returns null
    /// when nothing is owed any more, or the error when it still fails; exit must then let the user decide, because
    /// the next start would restore that session. A session saved since is never deleted by this.
    /// </summary>
    public Exception? RetryPendingStoreClear()
    {
        lock (_sync)
        {
            if (_pendingStoreClear is null)
            {
                return null;
            }

            try
            {
                _sessionStore.Clear();
                _pendingStoreClear = null;
                return null;
            }
            catch (Exception ex)
            {
                _pendingStoreClear = ex;
                return ex;
            }
        }
    }

    public Uri BuildUri(string relativePathAndQuery)
    {
        var baseUri = BaseUri ?? throw new InvalidOperationException("尚未配置 Mikan Hub 服务器地址");
        return new Uri(baseUri, relativePathAndQuery.TrimStart('/'));
    }

    public HttpRequestMessage CreateRequest(HttpMethod method, string relativePathAndQuery)
    {
        var uri = BuildUri(relativePathAndQuery);
        var req = new HttpRequestMessage(method, uri);
        if (method == HttpMethod.Post || method == HttpMethod.Patch || method == HttpMethod.Put || method == HttpMethod.Delete)
        {
            req.Headers.TryAddWithoutValidation("Origin", uri.GetLeftPart(UriPartial.Authority));
        }
        return req;
    }

    public async Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request,
        HttpCompletionOption completionOption = HttpCompletionOption.ResponseContentRead,
        TimeSpan? timeout = null,
        bool allowAutoPersistCookies = true,
        CancellationToken ct = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ArgumentNullException.ThrowIfNull(request);

        // The Cookie header comes from the container of the current session; the response's Set-Cookie is
        // applied only if the credentials it was sent with are still current when it arrives.
        SessionVersion sent;
        lock (_sync)
        {
            sent = new SessionVersion(_sessionEpoch, _sessionRevision);
            // Every response (and every ApiException built from it) tells which credentials its request used.
            request.Options.Set(SessionVersionOption, sent);
            if (request.RequestUri is { } uri)
            {
                var header = _cookieContainer.GetCookieHeader(uri);
                request.Headers.Remove("Cookie");
                if (header.Length > 0)
                {
                    request.Headers.TryAddWithoutValidation("Cookie", header);
                }
            }
        }

        var effectiveTimeout = timeout ?? DefaultRequestTimeout;
        if (effectiveTimeout == Timeout.InfiniteTimeSpan)
        {
            var resp = await _httpClient.SendAsync(request, completionOption, ct).ConfigureAwait(false);
            ApplyResponseCookies(resp, sent, allowAutoPersistCookies);
            return resp;
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(effectiveTimeout);
        var response = await _httpClient.SendAsync(request, completionOption, timeoutCts.Token).ConfigureAwait(false);
        ApplyResponseCookies(response, sent, allowAutoPersistCookies);
        return response;
    }

    /// <summary>
    /// Applies Set-Cookie to the container in the same critical section that bumps the revision (when the cookie
    /// content changed) and publishes the new state; persists a rotation of a confirmed session.
    /// </summary>
    private void ApplyResponseCookies(HttpResponseMessage response, SessionVersion sent, bool allowAutoPersistCookies)
    {
        var uri = response.RequestMessage?.RequestUri;
        if (uri is null || !response.Headers.TryGetValues("Set-Cookie", out var values))
        {
            return;
        }

        string? warning = null;
        var ended = false;
        lock (_sync)
        {
            if (!IsCurrentVersionLocked(sent))
            {
                // The response answers credentials that are no longer current (another session, or earlier cookies
                // of this one): its cookies must not replace or delete the current ones.
                return;
            }

            foreach (var value in values)
            {
                try
                {
                    _cookieContainer.SetCookies(uri, value);
                }
                catch (CookieException)
                {
                    // Same as the handler: an invalid Set-Cookie is not stored.
                }
            }

            if (!RecordContentLocked())
            {
                return;
            }

            if (_hasConfirmedSession && !IsSignedInLocked(requireConfirmed: true))
            {
                // The server removed the sign-in cookie: the session is over, also on disk, whatever auxiliary
                // cookies remain.
                warning = EndSessionLocked("服务器已结束登录，但清理本地凭据文件失败");
                ended = true;
            }
            else
            {
                PublishLocked();
            }

            if (!ended && allowAutoPersistCookies && _hasConfirmedSession && _baseUri is not null)
            {
                PersistRotationLocked(ref warning);
            }
        }

        if (ended)
        {
            SessionEndedByServer?.Invoke(warning);
        }
        else if (warning is not null)
        {
            NonFatalWarning?.Invoke(warning);
        }
    }

    /// <summary>Persists a rotation of the confirmed session's cookies; a failure is a warning, never a failed request.</summary>
    private void PersistRotationLocked(ref string? warning)
    {
        var baseUri = _baseUri!;
        var cookies = CookieSnapshotHelper.ExtractCookies(_cookieContainer, baseUri);
        try
        {
            _sessionStore.Save(new StoredSession(
                ServerUrl: baseUri.ToString().TrimEnd('/'),
                Cookies: cookies,
                UserDisplayName: _userDisplayName,
                SavedAtUtc: DateTimeOffset.UtcNow));
        }
        catch (Exception ex)
        {
            // P1-08: Never fail an already-completed 2xx request due to rotated-cookie disk save failure
            warning = $"会话 Cookie 续期保存失败（当前操作已完成）：{ex.Message}";
        }
    }

    private void ThrowIfSigningOutLocked()
    {
        if (_signingOut is not null)
        {
            throw new InvalidOperationException("正在退出登录，请稍后再登录。");
        }
    }

    /// <summary>
    /// The sign-in cookies of the session: family-hub's <see cref="AuthCookieNames"/> when present, otherwise every
    /// cookie the sign-in brought (other servers). Auxiliary cookies the server sets later never count.
    /// </summary>
    private void RecordCredentialsLocked()
    {
        var names = _baseUri is null
            ? new List<string>()
            : CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Select(c => c.Name).Distinct().ToList();
        var auth = names.Where(n => AuthCookieNames.Contains(n)).ToList();
        _credentialNames = new HashSet<string>(auth.Count > 0 ? auth : names, StringComparer.Ordinal);
    }

    /// <summary>Signed in while the primary sign-in cookie (access_token if it is one) is present.</summary>
    private bool IsSignedInLocked(bool requireConfirmed)
    {
        if ((requireConfirmed && !_hasConfirmedSession) || _baseUri is null || _credentialNames.Count == 0)
        {
            return false;
        }

        var present = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Select(c => c.Name).ToHashSet(StringComparer.Ordinal);
        return _credentialNames.Contains("access_token")
            ? present.Contains("access_token")
            : _credentialNames.Any(present.Contains);
    }

    private bool IsCurrentVersionLocked(SessionVersion version) =>
        version.Epoch == _sessionEpoch && version.Revision == _sessionRevision;

    private void BumpEpochLocked()
    {
        _sessionEpoch++;
        _sessionRevision++;
        _contentFingerprint = Fingerprint();
    }

    /// <summary>Bumps the revision when the container's cookies for the server changed; true when they did.</summary>
    private bool RecordContentLocked()
    {
        var fingerprint = Fingerprint();
        if (fingerprint == _contentFingerprint)
        {
            return false;
        }

        _contentFingerprint = fingerprint;
        _sessionRevision++;
        return true;
    }

    /// <summary>Only the sign-in cookies count: an auxiliary cookie changing is not a change of the session.</summary>
    private string Fingerprint() => _baseUri is null
        ? string.Empty
        : string.Join("\n", CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri)
            .Where(c => _credentialNames.Contains(c.Name))
            .Select(c => $"{c.Name}\t{c.Path}\t{c.Domain}\t{c.Value}\t{c.ExpiresUtc?.ToUnixTimeSeconds()}")
            .OrderBy(s => s, StringComparer.Ordinal));

    /// <summary>Publishes the signed-in session's sign-in cookies (none while signed out or signing out).</summary>
    private void PublishLocked()
    {
        IReadOnlyList<StoredCookie> cookies = !IsSignedInLocked(requireConfirmed: true)
            ? Array.Empty<StoredCookie>()
            : CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri!).Where(c => _credentialNames.Contains(c.Name)).ToList();
        Volatile.Write(ref _published, new SessionStateSnapshot(_sessionEpoch, _sessionRevision, _baseUri, cookies));
    }

    private static SocketsHttpHandler CreateHandler() => new()
    {
        UseCookies = false,
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        ConnectTimeout = TimeSpan.FromSeconds(15)
    };

    private static HttpClient CreateHttpClient(SocketsHttpHandler handler)
    {
        var client = new HttpClient(handler, disposeHandler: true)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
        client.DefaultRequestHeaders.UserAgent.Clear();
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("MikanHubWindows", "0.1.0"));
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        return client;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _httpClient.Dispose();
    }
}
