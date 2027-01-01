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
    /// True while the page still holds every cookie injected from the tray session: same name and path, the
    /// server host (WebView2 may report an injected host-only cookie as ".host"), the same value, unexpired.
    /// The page cannot renew the tray's session (family-hub issues it only at sign-in, with no refresh token;
    /// see ARCHITECTURE 4.2), so any other state means the page left that session: it signed out, or signed in
    /// on its own. Cookies the page holds besides the injected ones do not matter.
    /// </summary>
    public bool PageHoldsSession(
        IReadOnlyList<StoredCookie> injected,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(injected);
        ArgumentNullException.ThrowIfNull(webViewCookies);
        if (injected.Count == 0)
        {
            return false;
        }

        foreach (var t in injected)
        {
            var held = webViewCookies.Any(w =>
                w.Name == t.Name
                && NormalizePath(w.Path) == NormalizePath(t.Path)
                && IsServerHostDomain(w.Domain)
                && w.Value == t.Value
                && AppliesToOrigin(new StoredCookie(w.Name, w.Value, w.Domain, w.Path, w.Expires, w.Secure, w.HttpOnly), nowUtc));
            if (!held)
            {
                return false;
            }
        }

        return true;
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

    /// <summary>The server host, host-only or as reported back by WebView2 with a leading dot.</summary>
    private bool IsServerHostDomain(string domain) =>
        string.Equals(DomainKey(domain), _host, StringComparison.OrdinalIgnoreCase);

    private static string DomainKey(string domain) => domain.Trim().TrimStart('.');
}
