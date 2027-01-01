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

/// <summary>Outcome of comparing WebView2 cookies with the tray session, or of a tray sign-out.</summary>
public enum WebShellCookieSyncKind
{
    /// <summary>Nothing to do.</summary>
    NoChange,

    /// <summary>Same-origin session cookies were renewed in the web page: persist them through DPAPI.</summary>
    Renewed,

    /// <summary>The web page signed out or the session was cleared: clear DPAPI and return the tray to signed-out.</summary>
    SignedOutInWeb,

    /// <summary>The tray signed out: clear the WebView2 session cookies.</summary>
    ClearWebViewSession,
}

public sealed record WebShellCookieSyncDecision(
    WebShellCookieSyncKind Kind,
    IReadOnlyList<StoredCookie> CookiesToPersist)
{
    public static WebShellCookieSyncDecision Of(WebShellCookieSyncKind kind) => new(kind, Array.Empty<StoredCookie>());
}

/// <summary>
/// Pure cookie bridge between the DPAPI-backed tray session and the WebView2 main shell.
/// Only cookies that apply to the server origin (scheme/host/port, domain or host-only match, path scope)
/// cross the bridge in either direction; third-party and cross-origin cookies are always dropped.
/// StoredCookie has no SameSite/HostOnly data: SameSite defaults to Lax, and a Domain without a leading dot
/// is treated as host-only.
/// </summary>
public sealed class WebShellCookieBridge
{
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

    /// <summary>Maps the tray session cookies to WebView2 descriptors, keeping only same-origin, unexpired ones.</summary>
    public IReadOnlyList<WebShellCookieDescriptor> ToWebViewCookies(IReadOnlyList<StoredCookie> cookies, DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(cookies);
        var result = new List<WebShellCookieDescriptor>();
        foreach (var c in cookies)
        {
            if (!AppliesToOrigin(c, nowUtc)) continue;
            result.Add(new WebShellCookieDescriptor(
                c.Name, c.Value, c.Domain, NormalizePath(c.Path), c.ExpiresUtc, c.Secure, c.HttpOnly, WebShellCookieSameSite.Lax));
        }

        return result;
    }

    /// <summary>
    /// Compares cookies read back from WebView2 with the current tray session.
    /// A missing or expired session cookie means the web page signed out; a changed value or expiry of a
    /// session cookie means a renewal to persist. Only cookies the tray session already holds are written back:
    /// other same-origin cookies the page sets (UI state, flow nonces) and cross-origin cookies never are.
    /// WebView2 may report an injected host-only cookie as a ".host" domain cookie and keep sub-second expiry,
    /// so the domain's leading dot is ignored and expiry compares within one second.
    /// </summary>
    public WebShellCookieSyncDecision CompareWithSession(
        IReadOnlyList<StoredCookie> sessionCookies,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(sessionCookies);
        ArgumentNullException.ThrowIfNull(webViewCookies);

        var session = sessionCookies.Where(c => AppliesToOrigin(c, nowUtc)).ToList();
        if (session.Count == 0) return WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.NoChange);

        var web = webViewCookies
            .Select(w => new StoredCookie(w.Name, w.Value, w.Domain, w.Path, w.Expires, w.Secure, w.HttpOnly))
            .Where(c => AppliesToOrigin(c, nowUtc))
            .ToList();

        var persist = new List<StoredCookie>(session.Count);
        var changed = false;
        foreach (var s in session)
        {
            var w = web.FirstOrDefault(x => SameKey(x, s));
            if (w is null)
            {
                return WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.SignedOutInWeb);
            }

            if (w.Value != s.Value || !ExpiryEquals(w.ExpiresUtc, s.ExpiresUtc))
            {
                changed = true;
            }

            // Keep the tray's domain spelling so the DPAPI session stays in the form it was issued in.
            persist.Add(w with { Domain = s.Domain, Path = NormalizePath(s.Path) });
        }

        return changed
            ? new WebShellCookieSyncDecision(WebShellCookieSyncKind.Renewed, persist)
            : WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.NoChange);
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

    /// <summary>The tray signed out: the WebView2 session must be cleared too.</summary>
    public WebShellCookieSyncDecision OnTraySignedOut() => WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.ClearWebViewSession);

    internal bool AppliesToOrigin(StoredCookie cookie, DateTimeOffset nowUtc)
    {
        if (string.IsNullOrEmpty(cookie.Name) || string.IsNullOrWhiteSpace(cookie.Domain)) return false;
        if (cookie.ExpiresUtc is { } exp && exp <= nowUtc) return false;
        if (cookie.Secure && _baseUri.Scheme != Uri.UriSchemeHttps) return false;
        return DomainMatches(cookie.Domain) && PathInScope(NormalizePath(cookie.Path));
    }

    private bool DomainMatches(string domain)
    {
        var d = domain.Trim().TrimEnd('.').ToLowerInvariant();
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

    private static bool SameKey(StoredCookie a, StoredCookie b) =>
        a.Name == b.Name
        && string.Equals(DomainKey(a.Domain), DomainKey(b.Domain), StringComparison.OrdinalIgnoreCase)
        && NormalizePath(a.Path) == NormalizePath(b.Path);

    private static string DomainKey(string domain) => domain.Trim().Trim('.');

    private static bool ExpiryEquals(DateTimeOffset? a, DateTimeOffset? b) =>
        a is null || b is null
            ? a is null && b is null
            : (a.Value - b.Value).Duration() < TimeSpan.FromSeconds(1);
}
