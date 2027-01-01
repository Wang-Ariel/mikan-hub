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
}

/// <summary>A sign-out in progress: the session of <see cref="Epoch"/> is no longer usable locally.</summary>
public sealed record SignOutTicket(long Epoch, bool HadSession);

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
    private SessionStateSnapshot _published = SessionStateSnapshot.None;

    public TimeSpan DefaultRequestTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public TimeSpan TransferTimeout { get; set; } = TimeSpan.FromMinutes(10);

    public event Action<string>? NonFatalWarning;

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
    /// has unexpired session cookies. Reads the published snapshot: never waits for a DPAPI write.
    /// </summary>
    public bool HasSessionCookies
    {
        get
        {
            var now = DateTimeOffset.UtcNow;
            return Volatile.Read(ref _published).Cookies.Any(c => c.ExpiresUtc is not { } exp || exp > now);
        }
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
                    _sessionStore.Clear();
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

            _baseUri ??= savedUri;
            CookieSnapshotHelper.ApplyCookies(_cookieContainer, _baseUri, saved.Cookies);
            _userDisplayName = saved.UserDisplayName;
            _hasConfirmedSession = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Count > 0;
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
            _hasConfirmedSession = true;
            _signingOut = null;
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

            _cookieContainer = nextContainer;
            _userDisplayName = nextUser;
            _hasConfirmedSession = true;
            _signingOut = null;
            _lastSessionLoadStatus = SessionLoadStatus.Loaded;
            _lastSessionLoadError = null;
            BumpEpochLocked();
            PublishLocked();
        }
    }

    /// <summary>
    /// Starts a sign-out: the session becomes unusable locally at once (no cookies published, a new epoch) while
    /// the container keeps the cookies for the remote revoke. Calling it again during the same sign-out returns
    /// the same ticket. Finish with <see cref="EndSignOut"/>.
    /// </summary>
    public SignOutTicket BeginSignOut()
    {
        lock (_sync)
        {
            if (_signingOut is { } running)
            {
                return running;
            }

            var hadSession = _hasConfirmedSession && _baseUri is not null
                && CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Count > 0;
            _hasConfirmedSession = false;
            BumpEpochLocked();
            _signingOut = new SignOutTicket(_sessionEpoch, hadSession);
            PublishLocked();
            return _signingOut;
        }
    }

    /// <summary>
    /// Ends the sign-out of <paramref name="ticket"/>: clears memory and the DPAPI file, unless another session was
    /// committed meanwhile (then nothing of it is touched and false is returned). Throws when deleting the DPAPI
    /// file fails; memory is cleared either way.
    /// </summary>
    public bool EndSignOut(SignOutTicket ticket)
    {
        ArgumentNullException.ThrowIfNull(ticket);
        lock (_sync)
        {
            if (_sessionEpoch != ticket.Epoch)
            {
                return false;
            }

            _cookieContainer = new CookieContainer();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            _signingOut = null;
            BumpEpochLocked();
            PublishLocked();
            _sessionStore.Clear();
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
            BumpEpochLocked();
            PublishLocked();
            return _sessionEpoch;
        }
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
            BumpEpochLocked();
            PublishLocked();
            _sessionStore.Clear();
        }
    }

    /// <summary>
    /// Invalidates the local session upon 401 Unauthorized so all UI entry points consistently
    /// switch to unauthenticated state. Returns an optional cleanup warning if file deletion failed.
    /// </summary>
    public string? InvalidateSessionOnUnauthorized()
    {
        lock (_sync)
        {
            _cookieContainer = new CookieContainer();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            BumpEpochLocked();
            PublishLocked();
            try
            {
                _sessionStore.Clear();
                return null;
            }
            catch (Exception ex)
            {
                return $"登录已失效，但清理本地过期凭据文件失败：{ex.Message}";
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
        // applied only if that session is still current when it arrives.
        long sentEpoch;
        lock (_sync)
        {
            sentEpoch = _sessionEpoch;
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
            ApplyResponseCookies(resp, sentEpoch, allowAutoPersistCookies);
            return resp;
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(effectiveTimeout);
        var response = await _httpClient.SendAsync(request, completionOption, timeoutCts.Token).ConfigureAwait(false);
        ApplyResponseCookies(response, sentEpoch, allowAutoPersistCookies);
        return response;
    }

    /// <summary>
    /// Applies Set-Cookie to the container in the same critical section that bumps the revision (when the cookie
    /// content changed) and publishes the new state; persists a rotation of a confirmed session.
    /// </summary>
    private void ApplyResponseCookies(HttpResponseMessage response, long sentEpoch, bool allowAutoPersistCookies)
    {
        var uri = response.RequestMessage?.RequestUri;
        if (uri is null || !response.Headers.TryGetValues("Set-Cookie", out var values))
        {
            return;
        }

        string? warning = null;
        lock (_sync)
        {
            if (_sessionEpoch != sentEpoch)
            {
                // The response belongs to a session that has ended or been replaced: its cookies must not leak
                // into the current one.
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

            PublishLocked();
            if (!allowAutoPersistCookies || !_hasConfirmedSession || _baseUri is null)
            {
                return;
            }

            var cookies = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
            if (cookies.Count == 0)
            {
                return;
            }

            try
            {
                _sessionStore.Save(new StoredSession(
                    ServerUrl: _baseUri.ToString().TrimEnd('/'),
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

        if (warning is not null)
        {
            NonFatalWarning?.Invoke(warning);
        }
    }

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

    private string Fingerprint() => _baseUri is null
        ? string.Empty
        : string.Join("\n", CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri)
            .Select(c => $"{c.Name}\t{c.Path}\t{c.Domain}\t{c.Value}\t{c.ExpiresUtc?.ToUnixTimeSeconds()}")
            .OrderBy(s => s, StringComparer.Ordinal));

    private void PublishLocked()
    {
        var cookies = !_hasConfirmedSession || _baseUri is null
            ? Array.Empty<StoredCookie>()
            : CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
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
