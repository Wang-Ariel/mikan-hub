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
    /// A missing or expired session cookie means the web page signed out; changed same-origin values or expiry
    /// mean a renewal to persist. Cross-origin cookies are never written back.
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

        foreach (var s in session)
        {
            if (!web.Any(w => SameKey(w, s)))
            {
                return WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.SignedOutInWeb);
            }
        }

        var changed = web.Count != session.Count
            || web.Any(w => !session.Any(s => SameKey(s, w) && s.Value == w.Value && s.ExpiresUtc == w.ExpiresUtc));
        return changed
            ? new WebShellCookieSyncDecision(WebShellCookieSyncKind.Renewed, web)
            : WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.NoChange);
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
        && string.Equals(a.Domain.TrimEnd('.'), b.Domain.TrimEnd('.'), StringComparison.OrdinalIgnoreCase)
        && NormalizePath(a.Path) == NormalizePath(b.Path);
}
