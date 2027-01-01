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

    /// <summary>Session cookies were renewed in the web page: persist them through DPAPI.</summary>
    Renewed,

    /// <summary>The web page signed out or the session was cleared: clear DPAPI and return the tray to signed-out.</summary>
    SignedOutInWeb,

    /// <summary>The tray signed out: clear the WebView2 session cookies.</summary>
    ClearWebViewSession,

    /// <summary>Only the tray's copy changed (native rotation): push the tray cookies into WebView2.</summary>
    TrayRenewed,

    /// <summary>Both sides changed the same cookie since the last sync: the tray (DPAPI) wins and the user is told.</summary>
    Conflict,
}

public sealed record WebShellCookieSyncDecision(
    WebShellCookieSyncKind Kind,
    IReadOnlyList<StoredCookie> CookiesToPersist,
    IReadOnlyList<StoredCookie>? CookiesToPushToWeb = null)
{
    public static WebShellCookieSyncDecision Of(WebShellCookieSyncKind kind) => new(kind, Array.Empty<StoredCookie>());

    /// <summary>The cookies both sides hold after the decision is applied (the new last-synced snapshot).</summary>
    public IReadOnlyList<StoredCookie>? Agreed { get; init; }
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

    /// <summary>
    /// Compares cookies read back from WebView2 with the current tray session, without a last-synced snapshot:
    /// any difference is taken as a renewal in the page. Prefer <see cref="Reconcile"/>.
    /// </summary>
    public WebShellCookieSyncDecision CompareWithSession(
        IReadOnlyList<StoredCookie> sessionCookies,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        DateTimeOffset nowUtc) => Reconcile(sessionCookies, webViewCookies, lastSynced: null, nowUtc);

    /// <summary>
    /// Three-way comparison of the tray session (T), the page (W) and the last values both sides agreed on (L),
    /// per session cookie: W == T is unchanged; W != T with T == L is a renewal in the page (persist W);
    /// W != T with W == L is a renewal by the tray (push T into the page); both differing from L is a conflict
    /// (the tray wins, the page gets T, the user is told). A session cookie missing from the page means the
    /// page signed out. WebView2 may report an injected host-only cookie as a ".host" domain cookie and keep
    /// sub-second expiry, so the domain's leading dot is ignored and expiry compares within one second.
    /// Other cookies the page sets and cross-origin cookies are never written back.
    /// </summary>
    public WebShellCookieSyncDecision Reconcile(
        IReadOnlyList<StoredCookie> sessionCookies,
        IReadOnlyList<WebShellCookieDescriptor> webViewCookies,
        IReadOnlyList<StoredCookie>? lastSynced,
        DateTimeOffset nowUtc)
    {
        ArgumentNullException.ThrowIfNull(sessionCookies);
        ArgumentNullException.ThrowIfNull(webViewCookies);

        var session = SessionCookies(sessionCookies, nowUtc);
        if (session.Count == 0) return WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.NoChange);

        var web = webViewCookies
            .Select(w => new StoredCookie(w.Name, w.Value, w.Domain, w.Path, w.Expires, w.Secure, w.HttpOnly))
            .Where(c => IsSessionCookieName(c.Name) && AppliesToOrigin(c, nowUtc))
            .ToList();

        var agreed = new List<StoredCookie>(session.Count);
        bool webChanged = false, trayChanged = false, conflict = false;
        foreach (var s in session)
        {
            var w = web.FirstOrDefault(x => SameKey(x, s));
            var l = lastSynced?.FirstOrDefault(x => SameKey(x, s));
            if (w is null)
            {
                if (l is null && lastSynced is not null)
                {
                    // A cookie the tray gained after the last sync: the page has not seen it yet.
                    trayChanged = true;
                    agreed.Add(s);
                    continue;
                }

                return WebShellCookieSyncDecision.Of(WebShellCookieSyncKind.SignedOutInWeb);
            }

            // Keep the tray's domain spelling so the DPAPI session stays in the form it was issued in.
            var webInTrayForm = w with { Domain = s.Domain, Path = NormalizePath(s.Path) };
            if (ValueEquals(w, s))
            {
                agreed.Add(s);
            }
            else if (l is null || ValueEquals(s, l))
            {
                webChanged = true;
                agreed.Add(webInTrayForm);
            }
            else if (ValueEquals(w, l))
            {
                trayChanged = true;
                agreed.Add(s);
            }
            else
            {
                conflict = true;
                agreed.Add(s);
            }
        }

        if (conflict)
        {
            return new WebShellCookieSyncDecision(WebShellCookieSyncKind.Conflict, Array.Empty<StoredCookie>(), agreed) { Agreed = agreed };
        }

        if (webChanged)
        {
            return new WebShellCookieSyncDecision(WebShellCookieSyncKind.Renewed, agreed, trayChanged ? agreed : null) { Agreed = agreed };
        }

        return trayChanged
            ? new WebShellCookieSyncDecision(WebShellCookieSyncKind.TrayRenewed, Array.Empty<StoredCookie>(), agreed) { Agreed = agreed }
            : new WebShellCookieSyncDecision(WebShellCookieSyncKind.NoChange, Array.Empty<StoredCookie>()) { Agreed = agreed };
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

    private static bool SameKey(StoredCookie a, StoredCookie b) =>
        a.Name == b.Name
        && string.Equals(DomainKey(a.Domain), DomainKey(b.Domain), StringComparison.OrdinalIgnoreCase)
        && NormalizePath(a.Path) == NormalizePath(b.Path);

    private static bool ValueEquals(StoredCookie a, StoredCookie b) => a.Value == b.Value && ExpiryEquals(a.ExpiresUtc, b.ExpiresUtc);

    private static string DomainKey(string domain) => domain.Trim().TrimStart('.');

    private static bool ExpiryEquals(DateTimeOffset? a, DateTimeOffset? b) =>
        a is null || b is null
            ? a is null && b is null
            : (a.Value - b.Value).Duration() < TimeSpan.FromSeconds(1);
}
