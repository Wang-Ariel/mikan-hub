using OrangeHub.Core.Security;

namespace OrangeHub.Core.Shell;

/// <summary>SameSite attribute for a cookie injected into WebView2.</summary>
public enum WebShellCookieSameSite
{
    Lax,
    Strict,
    None,
}

/// <summary>Cookie description ready to be created through the WebView2 CookieManager.</summary>
public sealed record WebShellCookieDescriptor(
    string Name,
    string Value,
    string Domain,
    string Path,
    DateTimeOffset? Expires,
    bool Secure,
    bool HttpOnly,
    WebShellCookieSameSite SameSite);

/// <summary>A session cookie of the server host, identified by name and path.</summary>
public readonly record struct WebShellCookieKey(string Name, string Path);

/// <summary>What each side held for one cookie when the two were last known to agree (null: absent).</summary>
public sealed record WebShellCookieSides(StoredCookie? Tray, StoredCookie? Web);

/// <summary>
/// A change to one page cookie: set it to <see cref="Value"/>, or delete <see cref="Existing"/>.
/// <see cref="Current"/> is the page value it replaces.
/// </summary>
public sealed record WebShellCookieWebUpdate(
    WebShellCookieKey Key,
    StoredCookie? Value,
    StoredCookie? Current,
    WebShellCookieDescriptor? Existing);

/// <summary>
/// The result of comparing both sides with the per-cookie snapshot. <see cref="Resolved"/> is the value every
/// cookie should have on both sides afterwards (null: absent).
/// </summary>
public sealed record WebShellSyncPlan(
    IReadOnlyDictionary<WebShellCookieKey, StoredCookie?> Resolved,
    bool PersistToTray,
    IReadOnlyList<WebShellCookieWebUpdate> WebUpdates,
    IReadOnlyList<WebShellCookieKey> Conflicts,
    bool WebSignedOut)
{
    /// <summary>The session cookies the tray must hold afterwards.</summary>
    public IReadOnlyList<StoredCookie> TrayCookies => Resolved.Values.OfType<StoredCookie>().ToList();
}
/// <summary>
/// Pure cookie bridge between the DPAPI-backed tray session and the WebView2 main shell.
/// Only the server's authentication cookies (<see cref="SessionCookieNames"/>) cross the bridge, and only as
/// host-only cookies of the server host with a path in scope; parent-domain, other-host, auxiliary and
/// third-party cookies never do, in either direction.
/// StoredCookie has no SameSite/HostOnly data: SameSite defaults to Lax, and a Domain without a leading dot
/// is treated as host-only.
/// </summary>
public sealed class WebShellCookieBridge
{
    /// <summary>Cookies family-hub uses for a session (family-hub/server.js issueDesktopSession, clearPingvinSessionCookies).</summary>
    public static readonly IReadOnlyCollection<string> SessionCookieNames = new[] { "access_token", "refresh_token" };

    private readonly Uri _baseUri;
    private readonly string _host;
    private readonly string _basePath;

    public WebShellCookieBridge(Uri baseUri)
    {
        ArgumentNullException.ThrowIfNull(baseUri);
        if (!baseUri.IsAbsoluteUri || (baseUri.Scheme != Uri.UriSchemeHttp && baseUri.Scheme != Uri.UriSchemeHttps))
        {
            throw new ArgumentException("Base URL must be an absolute http(s) URL.", nameof(baseUri));
        }

        _baseUri = baseUri;
        _host = WebShellNavigationPolicy.NormalizeHost(baseUri);
        var path = baseUri.AbsolutePath;
        _basePath = string.IsNullOrEmpty(path) ? "/" : path;
    }

    /// <summary>Maps the tray session to WebView2 descriptors: unexpired host-only session cookies of the server host.</summary>
    public IReadOnlyList<WebShellCookieDescriptor> ToWebViewCookies(IReadOnlyList<StoredCookie> cookies, DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(cookies);
        return SessionCookies(cookies, nowUtc)
            .Select(c => new WebShellCookieDescriptor(
                c.Name, c.Value, c.Domain.Trim(), NormalizePath(c.Path), c.ExpiresUtc, c.Secure, c.HttpOnly, WebShellCookieSameSite.Lax))
            .ToList();
    }

    /// <summary>The tray cookies that may cross the bridge.</summary>
    public IReadOnlyList<StoredCookie> SessionCookies(IReadOnlyList<StoredCookie> cookies, DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(cookies);
        return cookies.Where(c => IsSessionCookieName(c.Name) && IsHostOnlyForServer(c.Domain) && AppliesToOrigin(c, nowUtc)).ToList();
    }

    /// <summary>The WebView2 descriptor for one tray cookie (SameSite Lax, see the class remarks).</summary>
    public WebShellCookieDescriptor ToDescriptor(StoredCookie c) =>
        new(c.Name, c.Value, c.Domain.Trim(), NormalizePath(c.Path), c.ExpiresUtc, c.Secure, c.HttpOnly, WebShellCookieSameSite.Lax);

    /// <summary>The snapshot right after the tray cookies were injected into an empty page: both sides agree.</summary>
    public Dictionary<WebShellCookieKey, WebShellCookieSides> InitialSnapshot(IReadOnlyList<StoredCookie> injected)
    {
        ArgumentNullException.ThrowIfNull(injected);
        return injected.ToDictionary(KeyOf, c => new WebShellCookieSides(c, c));
    }

    /// <summary>
    /// Compares, per session cookie, the tray value T and the page value W with the values each side held when
    /// they last agreed (LT, LW in <paramref name="snapshot"/>). A side changed when its value differs from its
    /// own last value:
    /// <list type="bullet">
    /// <item>T == W: nothing to do for this cookie (even if both changed the same way).</item>
    /// <item>only the page changed: the page value wins and is persisted (a deletion included);</item>
    /// <item>the tray changed, or neither did but they differ: the tray value wins and is pushed to the page;</item>
    /// <item>both changed to different values: a conflict for this cookie only; the tray value wins.</item>
    /// </list>
    /// When the page holds no session cookie any more but held one at the last agreement, the page signed out.
    /// Only host-only cookies of the server host with a session name take part; WebView2 may report an injected
    /// host-only cookie with a ".host" domain and sub-second expiry, so the leading dot is ignored and expiry
    /// compares within one second. Cookies persisted from the page keep the tray's domain spelling.
    /// </summary>
    public WebShellSyncPlan Plan(
        IReadOnlyList<StoredCookie> trayCookies,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        IReadOnlyDictionary<WebShellCookieKey, WebShellCookieSides> snapshot,
        DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(trayCookies);
        ArgumentNullException.ThrowIfNull(webViewCookies);
        ArgumentNullException.ThrowIfNull(snapshot);

        var tray = SessionCookies(trayCookies, nowUtc).GroupBy(KeyOf).ToDictionary(g => g.Key, g => g.First());
        var web = new Dictionary<WebShellCookieKey, (StoredCookie Cookie, WebShellCookieDescriptor Source)>();
        foreach (var w in webViewCookies)
        {
            var c = new StoredCookie(w.Name, w.Value, w.Domain, w.Path, w.Expires, w.Secure, w.HttpOnly);
            if (!IsSessionCookieName(c.Name) || !IsServerHostDomain(c.Domain) || !AppliesToOrigin(c, nowUtc))
            {
                continue;
            }

            var key = KeyOf(c);
            // Prefer the host-only spelling if WebView2 reports the cookie twice.
            if (!web.ContainsKey(key) || !w.Domain.Trim().StartsWith('.'))
            {
                web[key] = (c, w);
            }
        }

        var webSignedOut = web.Count == 0 && snapshot.Values.Any(s => s.Web is not null);
        var resolved = new Dictionary<WebShellCookieKey, StoredCookie?>();
        var updates = new List<WebShellCookieWebUpdate>();
        var conflicts = new List<WebShellCookieKey>();
        var persist = false;
        foreach (var key in tray.Keys.Concat(web.Keys).Concat(snapshot.Keys).Distinct())
        {
            var t = tray.GetValueOrDefault(key);
            var hasWeb = web.TryGetValue(key, out var webEntry);
            var w = hasWeb ? webEntry.Cookie : null;
            var last = snapshot.GetValueOrDefault(key);
            var trayChanged = !ValueEquals(t, last?.Tray);
            var webChanged = !ValueEquals(w, last?.Web);

            StoredCookie? r;
            if (ValueEquals(t, w))
            {
                r = t;
            }
            else if (webChanged && !trayChanged)
            {
                r = w is null ? null : w with { Domain = t?.Domain ?? last?.Tray?.Domain ?? _host, Path = key.Path };
            }
            else
            {
                if (webChanged)
                {
                    conflicts.Add(key);
                }

                r = t;
            }

            resolved[key] = r;
            persist |= !ValueEquals(r, t);
            if (!ValueEquals(r, w))
            {
                updates.Add(new WebShellCookieWebUpdate(key, r, w, hasWeb ? webEntry.Source : null));
            }
        }

        return new WebShellSyncPlan(resolved, persist, updates, conflicts, webSignedOut);
    }

    /// <summary>
    /// Cookies WebView2 holds that do not belong to the server origin (third-party, other hosts, expired).
    /// The shell deletes them so the WebView2 profile never keeps third-party cookies.
    /// </summary>
    public IReadOnlyList<WebShellCookieDescriptor> SelectCookiesOutsideOrigin(
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(webViewCookies);
        return webViewCookies
            .Where(w => !AppliesToOrigin(new StoredCookie(w.Name, w.Value, w.Domain, w.Path, w.Expires, w.Secure, w.HttpOnly), nowUtc))
            .ToList();
    }

    internal bool AppliesToOrigin(StoredCookie cookie, DateTimeOffset nowUtc)
    {
        if (string.IsNullOrEmpty(cookie.Name) || string.IsNullOrWhiteSpace(cookie.Domain)) return false;
        if (cookie.ExpiresUtc is { } exp && exp <= nowUtc) return false;
        if (cookie.Secure && _baseUri.Scheme != Uri.UriSchemeHttps) return false;
        return DomainMatches(cookie.Domain) && PathInScope(NormalizePath(cookie.Path));
    }

    private static bool IsSessionCookieName(string name) => SessionCookieNames.Contains(name, StringComparer.Ordinal);

    private bool IsHostOnlyForServer(string domain)
    {
        var d = domain.Trim().ToLowerInvariant();
        return !d.StartsWith('.') && d == _host;
    }

    private bool DomainMatches(string domain)
    {
        var d = domain.Trim().ToLowerInvariant();
        if (d.StartsWith('.'))
        {
            d = d[1..];
            return d.Length > 0 && (_host == d || _host.EndsWith("." + d, StringComparison.Ordinal));
        }

        // Host-only cookie: exact host match.
        return _host == d;
    }

    private bool PathInScope(string path) =>
        _basePath.StartsWith(path, StringComparison.Ordinal) || path.StartsWith(_basePath, StringComparison.Ordinal);

    private static string NormalizePath(string? path) =>
        string.IsNullOrEmpty(path) || path[0] != '/' ? "/" : path;

    private static WebShellCookieKey KeyOf(StoredCookie c) => new(c.Name, NormalizePath(c.Path));

    /// <summary>The server host, host-only or as reported back by WebView2 with a leading dot.</summary>
    private bool IsServerHostDomain(string domain) =>
        string.Equals(DomainKey(domain), _host, StringComparison.OrdinalIgnoreCase);

    private static bool ValueEquals(StoredCookie? a, StoredCookie? b) =>
        a is null || b is null
            ? a is null && b is null
            : a.Value == b.Value && ExpiryEquals(a.ExpiresUtc, b.ExpiresUtc);

    private static string DomainKey(string domain) => domain.Trim().TrimStart('.');

    private static bool ExpiryEquals(DateTimeOffset? a, DateTimeOffset? b) =>
        a is null || b is null
            ? a is null && b is null
            : (a.Value - b.Value).Duration() < TimeSpan.FromSeconds(1);
}
