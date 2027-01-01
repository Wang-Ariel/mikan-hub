using System.Net;
using System.Net.Http.Headers;
using OrangeHub.Core.Config;
using OrangeHub.Core.Security;

namespace OrangeHub.Core.Http;

/// <summary>
/// The tray session as one atomic read. <see cref="Epoch"/> changes whenever who is signed in may change
/// (sign-in, sign-out, expiry, server switch, restore); <see cref="Revision"/> changes whenever the session
/// cookies change (including rotation by the server). Every epoch change is also a revision change.
/// </summary>
public sealed record SessionStateSnapshot(long Epoch, long Revision, IReadOnlyList<StoredCookie> Cookies)
{
    public static readonly SessionStateSnapshot None = new(-1, -1, Array.Empty<StoredCookie>());
}

public sealed class OrangeHubHttpClient : IDisposable
{
    private readonly ISessionStore _sessionStore;
    private readonly object _sync = new();
    private SocketsHttpHandler _handler;
    private HttpClient _httpClient;
    private CookieContainer _cookieContainer;
    private Uri? _baseUri;
    private string? _userDisplayName;
    private bool _hasConfirmedSession;
    private SessionLoadStatus _lastSessionLoadStatus = SessionLoadStatus.NotFound;
    private string? _lastSessionLoadError;
    private bool _disposed;
    private long _sessionEpoch;
    private long _sessionRevision;

    public TimeSpan DefaultRequestTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public TimeSpan TransferTimeout { get; set; } = TimeSpan.FromMinutes(10);

    public event Action<string>? NonFatalWarning;

    public OrangeHubHttpClient(ISessionStore sessionStore, string? initialServerUrl = null)
    {
        _sessionStore = sessionStore ?? throw new ArgumentNullException(nameof(sessionStore));
        _cookieContainer = new CookieContainer();
        _handler = CreateHandler(_cookieContainer);
        _httpClient = CreateHttpClient(_handler);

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
    /// has active session cookies in the CookieContainer.
    /// </summary>
    public bool HasSessionCookies
    {
        get
        {
            lock (_sync)
            {
                if (!_hasConfirmedSession || _baseUri is null) return false;
                return CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Count > 0;
            }
        }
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

    /// <summary>The current session with its epoch and revision, read under one lock.</summary>
    public SessionStateSnapshot GetSessionState()
    {
        lock (_sync)
        {
            var cookies = !_hasConfirmedSession || _baseUri is null
                ? Array.Empty<StoredCookie>()
                : CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
            return new SessionStateSnapshot(_sessionEpoch, _sessionRevision, cookies);
        }
    }

    public IReadOnlyList<StoredCookie> GetCurrentCookiesSnapshot()
    {
        lock (_sync)
        {
            if (!_hasConfirmedSession || _baseUri is null) return Array.Empty<StoredCookie>();
            return CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
        }
    }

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

            _baseUri = nextUri;
            if (!changed)
            {
                return;
            }

            // Another server is another session, whether or not the old cookies are cleared.
            BumpEpochLocked();
            if (clearCookiesIfChanged)
            {
                ResetCookieContainerLocked();
                _userDisplayName = null;
                _hasConfirmedSession = false;
                _sessionStore.Clear();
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
            _lastSessionLoadStatus = SessionLoadStatus.Loaded;
            _lastSessionLoadError = null;
            BumpEpochLocked();
        }
    }

    /// <summary>
    /// Atomically persists freshly issued cookies via DPAPI BEFORE swapping the active CookieContainer,
    /// so any disk/DPAPI save failure leaves the existing in-memory session completely untouched.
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

            var oldClient = _httpClient;
            _cookieContainer = nextContainer;
            _handler = CreateHandler(_cookieContainer);
            _httpClient = CreateHttpClient(_handler);
            oldClient.Dispose();

            _userDisplayName = nextUser;
            _hasConfirmedSession = true;
            _lastSessionLoadStatus = SessionLoadStatus.Loaded;
            _lastSessionLoadError = null;

            // A sign-in is committed together with a new epoch, so nothing read from the previous session can be
            // written onto this one (see TryReplaceSessionCookies and TryClearSession).
            BumpEpochLocked();
        }
    }

    /// <summary>
    /// Replaces the cookies named in <paramref name="managedNames"/> with <paramref name="replacements"/>, keeping
    /// every other cookie and persisting first, but only while the session is still the one read in
    /// <paramref name="expected"/>: same epoch, and the same revision or (after a rotation that changed nothing)
    /// the same cookies. Returns false, changing nothing, when the session changed since it was read; throws when
    /// the DPAPI write fails (the in-memory session is then untouched).
    /// </summary>
    public bool TryReplaceSessionCookies(
        SessionStateSnapshot expected,
        IReadOnlyCollection<string> managedNames,
        IReadOnlyList<StoredCookie> replacements)
    {
        ArgumentNullException.ThrowIfNull(expected);
        ArgumentNullException.ThrowIfNull(managedNames);
        ArgumentNullException.ThrowIfNull(replacements);
        lock (_sync)
        {
            if (_sessionEpoch != expected.Epoch || !_hasConfirmedSession || _baseUri is null)
            {
                return false;
            }

            var current = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
            if (_sessionRevision != expected.Revision && !SameCookies(current, expected.Cookies))
            {
                return false;
            }

            var next = current
                .Where(c => !managedNames.Contains(c.Name))
                .Concat(replacements)
                .ToList();
            var nextContainer = new CookieContainer();
            CookieSnapshotHelper.ApplyCookies(nextContainer, _baseUri, next);
            var applied = CookieSnapshotHelper.ExtractCookies(nextContainer, _baseUri);
            if (applied.Count == 0)
            {
                throw new InvalidOperationException("没有可保存的登录 Cookie");
            }

            _sessionStore.Save(new StoredSession(
                ServerUrl: _baseUri.ToString().TrimEnd('/'),
                Cookies: applied,
                UserDisplayName: _userDisplayName,
                SavedAtUtc: DateTimeOffset.UtcNow));

            var oldClient = _httpClient;
            _cookieContainer = nextContainer;
            _handler = CreateHandler(_cookieContainer);
            _httpClient = CreateHttpClient(_handler);
            oldClient.Dispose();
            _sessionRevision++;
            return true;
        }
    }

    /// <summary>
    /// Clears the session (the DPAPI file first, then memory) only while it is still the session of
    /// <paramref name="expectedEpoch"/>. Returns false, changing nothing, when another session was committed
    /// since; throws when deleting the DPAPI file fails, leaving the session untouched so a retry clears again.
    /// </summary>
    public bool TryClearSession(long expectedEpoch)
    {
        lock (_sync)
        {
            if (_sessionEpoch != expectedEpoch)
            {
                return false;
            }

            _sessionStore.Clear();
            ResetCookieContainerLocked();
            _userDisplayName = null;
            BumpEpochLocked();
            return true;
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
            ResetCookieContainerLocked();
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
            ResetCookieContainerLocked();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            BumpEpochLocked();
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
            ResetCookieContainerLocked();
            _userDisplayName = null;
            _hasConfirmedSession = false;
            BumpEpochLocked();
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

        HttpClient client;
        lock (_sync)
        {
            client = _httpClient;
        }

        var effectiveTimeout = timeout ?? DefaultRequestTimeout;
        if (effectiveTimeout == Timeout.InfiniteTimeSpan)
        {
            var resp = await client.SendAsync(request, completionOption, ct).ConfigureAwait(false);
            MaybePersistRotatedCookies(resp, allowAutoPersistCookies);
            return resp;
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(effectiveTimeout);
        var response = await client.SendAsync(request, completionOption, timeoutCts.Token).ConfigureAwait(false);
        MaybePersistRotatedCookies(response, allowAutoPersistCookies);
        return response;
    }

    private void MaybePersistRotatedCookies(HttpResponseMessage response, bool allowAutoPersistCookies)
    {
        if (!allowAutoPersistCookies || !response.Headers.Contains("Set-Cookie"))
        {
            return;
        }

        string? warning = null;
        lock (_sync)
        {
            if (!_hasConfirmedSession || _baseUri is null)
            {
                return;
            }
            var cookies = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
            if (cookies.Count == 0)
            {
                return;
            }

            // The rotated cookies are already in memory: a read-back taken before must not overwrite them.
            _sessionRevision++;
            var snapshot = new StoredSession(
                ServerUrl: _baseUri.ToString().TrimEnd('/'),
                Cookies: cookies,
                UserDisplayName: _userDisplayName,
                SavedAtUtc: DateTimeOffset.UtcNow);
            try
            {
                _sessionStore.Save(snapshot);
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

    private static bool SameCookies(IReadOnlyList<StoredCookie> a, IReadOnlyList<StoredCookie> b) =>
        a.Count == b.Count && a.All(x => b.Any(y =>
            x.Name == y.Name && x.Value == y.Value && x.Path == y.Path
            && string.Equals(x.Domain, y.Domain, StringComparison.OrdinalIgnoreCase)
            && x.ExpiresUtc == y.ExpiresUtc));

    private void BumpEpochLocked()
    {
        _sessionEpoch++;
        _sessionRevision++;
    }

    private void ResetCookieContainerLocked()
    {
        var oldClient = _httpClient;
        _cookieContainer = new CookieContainer();
        _handler = CreateHandler(_cookieContainer);
        _httpClient = CreateHttpClient(_handler);
        _hasConfirmedSession = false;
        oldClient.Dispose();
    }

    private static SocketsHttpHandler CreateHandler(CookieContainer cookieContainer) => new()
    {
        CookieContainer = cookieContainer,
        UseCookies = true,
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
