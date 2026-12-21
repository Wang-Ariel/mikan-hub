using System.Net;
using System.Net.Http.Headers;
using OrangeHub.Core.Config;
using OrangeHub.Core.Security;

namespace OrangeHub.Core.Http;

public sealed class OrangeHubHttpClient : IDisposable
{
    private readonly ISessionStore _sessionStore;
    private readonly object _sync = new();
    private SocketsHttpHandler _handler;
    private HttpClient _httpClient;
    private CookieContainer _cookieContainer;
    private Uri? _baseUri;
    private string? _userDisplayName;
    private bool _disposed;

    public TimeSpan DefaultRequestTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public TimeSpan TransferTimeout { get; set; } = TimeSpan.FromMinutes(10);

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

    public bool HasSessionCookies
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

    public IReadOnlyList<StoredCookie> GetCurrentCookiesSnapshot()
    {
        lock (_sync)
        {
            if (_baseUri is null) return Array.Empty<StoredCookie>();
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

            if (changed && clearCookiesIfChanged)
            {
                ResetCookieContainerLocked();
                _userDisplayName = null;
                _sessionStore.Clear();
            }
        }
    }

    public bool RestoreSavedSession()
    {
        var saved = _sessionStore.Load();
        if (saved is null || string.IsNullOrWhiteSpace(saved.ServerUrl) || saved.Cookies.Count == 0)
        {
            return false;
        }

        Uri savedUri;
        try
        {
            savedUri = new Uri(AppConfig.NormalizeServerUrl(saved.ServerUrl) + "/");
        }
        catch
        {
            return false;
        }

        lock (_sync)
        {
            if (_baseUri is not null &&
                !string.Equals(_baseUri.GetLeftPart(UriPartial.Authority),
                    savedUri.GetLeftPart(UriPartial.Authority),
                    StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            _baseUri ??= savedUri;
            CookieSnapshotHelper.ApplyCookies(_cookieContainer, _baseUri, saved.Cookies);
            _userDisplayName = saved.UserDisplayName;
            return CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri).Count > 0;
        }
    }

    public void PersistSession(string? userDisplayName = null)
    {
        lock (_sync)
        {
            if (_baseUri is null) return;
            if (!string.IsNullOrWhiteSpace(userDisplayName))
            {
                _userDisplayName = userDisplayName;
            }

            var cookies = CookieSnapshotHelper.ExtractCookies(_cookieContainer, _baseUri);
            if (cookies.Count == 0) return;

            var snapshot = new StoredSession(
                ServerUrl: _baseUri.ToString().TrimEnd('/'),
                Cookies: cookies,
                UserDisplayName: _userDisplayName,
                SavedAtUtc: DateTimeOffset.UtcNow);
            _sessionStore.Save(snapshot);
        }
    }

    public void ClearSession()
    {
        lock (_sync)
        {
            ResetCookieContainerLocked();
            _userDisplayName = null;
            _sessionStore.Clear();
        }
    }

    public Uri BuildUri(string relativePathAndQuery)
    {
        var baseUri = BaseUri ?? throw new InvalidOperationException("尚未配置 Orange Hub 服务器地址");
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
            MaybePersistRotatedCookies(resp);
            return resp;
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(effectiveTimeout);
        var response = await client.SendAsync(request, completionOption, timeoutCts.Token).ConfigureAwait(false);
        MaybePersistRotatedCookies(response);
        return response;
    }

    private void MaybePersistRotatedCookies(HttpResponseMessage response)
    {
        if (response.Headers.Contains("Set-Cookie") && HasSessionCookies)
        {
            PersistSession();
        }
    }

    private void ResetCookieContainerLocked()
    {
        var oldClient = _httpClient;
        _cookieContainer = new CookieContainer();
        _handler = CreateHandler(_cookieContainer);
        _httpClient = CreateHttpClient(_handler);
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
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("OrangeHubWindows", "0.1.0"));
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
