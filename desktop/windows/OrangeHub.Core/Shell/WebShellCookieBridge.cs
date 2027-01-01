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

/// <summary>What the page did with the tray session it was given.</summary>
public enum WebShellPageSessionKind
{
    /// <summary>It still holds exactly the injected cookies.</summary>
    Held,

    /// <summary>
    /// It holds the injected cookies with a new value or a later expiry, in the same scope and without losing
    /// HttpOnly or Secure: a renewal candidate, to be verified (same user) before it is written to the tray.
    /// </summary>
    Renewed,

    /// <summary>It no longer holds the session: signed out, expired, or replaced by a cookie of a wider or weaker kind.</summary>
    Left,
}

/// <summary>The page's state; <see cref="Cookies"/> are the page's values in tray form (same name, path, domain as injected).</summary>
public sealed record WebShellPageSession(WebShellPageSessionKind Kind, IReadOnlyList<StoredCookie> Cookies)
{
    /// <summary>True when only expiries changed (same values): no identity check is needed.</summary>
    public bool OnlyExpiryChanged { get; init; }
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

    /// <summary>
    /// What the page did with the injected cookies, per injected cookie: the page's cookie of the same name and
    /// path on the server host (WebView2 may report an injected host-only cookie as ".host"), unexpired.
    /// Missing, or HttpOnly/Secure dropped → <see cref="WebShellPageSessionKind.Left"/>; same value and expiry →
    /// held; a new value or a later expiry → <see cref="WebShellPageSessionKind.Renewed"/>. Cookies the page holds
    /// besides the injected ones do not matter.
    /// </summary>
    public WebShellPageSession Classify(
        IReadOnlyList<StoredCookie> injected,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(injected);
        ArgumentNullException.ThrowIfNull(webViewCookies);
        var left = new WebShellPageSession(WebShellPageSessionKind.Left, Array.Empty<StoredCookie>());
        if (injected.Count == 0)
        {
            return left;
        }

        var current = new List<StoredCookie>(injected.Count);
        var valueChanged = false;
        var expiryChanged = false;
        foreach (var t in injected)
        {
            var w = webViewCookies
                .Where(c => c.Name == t.Name
                    && NormalizePath(c.Path) == NormalizePath(t.Path)
                    && IsServerHostDomain(c.Domain)
                    && AppliesToOrigin(new StoredCookie(c.Name, c.Value, c.Domain, c.Path, c.Expires, c.Secure, c.HttpOnly), nowUtc))
                .OrderBy(c => c.Domain.Trim().StartsWith('.') ? 1 : 0)
                .FirstOrDefault();
            if (w is null || (t.HttpOnly && !w.HttpOnly) || (t.Secure && !w.Secure))
            {
                return left;
            }

            valueChanged |= w.Value != t.Value;
            expiryChanged |= Later(w.Expires, t.ExpiresUtc);
            current.Add(t with { Value = w.Value, ExpiresUtc = w.Expires ?? t.ExpiresUtc, Secure = w.Secure, HttpOnly = w.HttpOnly });
        }

        return valueChanged || expiryChanged
            ? new WebShellPageSession(WebShellPageSessionKind.Renewed, current) { OnlyExpiryChanged = !valueChanged }
            : new WebShellPageSession(WebShellPageSessionKind.Held, current);
    }

    /// <summary>True while the page still holds exactly the injected cookies (<see cref="Classify"/> is Held).</summary>
    public bool PageHoldsSession(
        IReadOnlyList<StoredCookie> injected,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        DateTimeOffset nowUtc) => Classify(injected, webViewCookies, nowUtc).Kind == WebShellPageSessionKind.Held;

    /// <summary>A later expiry by at least a second (WebView2 keeps sub-second precision the tray does not).</summary>
    private static bool Later(DateTimeOffset? page, DateTimeOffset? tray) =>
        page is { } p && (tray is not { } t || p - t >= TimeSpan.FromSeconds(1));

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

    /// <summary>The server host, host-only or as reported back by WebView2 with a leading dot.</summary>
    private bool IsServerHostDomain(string domain) =>
        string.Equals(DomainKey(domain), _host, StringComparison.OrdinalIgnoreCase);

    private static string DomainKey(string domain) => domain.Trim().TrimStart('.');
}
