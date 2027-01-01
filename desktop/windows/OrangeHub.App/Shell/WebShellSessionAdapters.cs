using Microsoft.Web.WebView2.Core;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;

namespace OrangeHub.App.Shell;

/// <summary>The WebView2 cookie store behind <see cref="IWebShellCookieJar"/>; every call needs WebView2 running.</summary>
internal sealed class WebViewCookieJar : IWebShellCookieJar
{
    private readonly Func<CoreWebView2?> _core;

    public WebViewCookieJar(Func<CoreWebView2?> core) => _core = core;

    public bool IsReady => _core() is not null;

    public async Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync()
    {
        var cookies = await Manager().GetCookiesAsync(null);
        return cookies.Select(ToDescriptor).ToList();
    }

    public void Set(WebShellCookieDescriptor c)
    {
        var manager = Manager();
        var cookie = manager.CreateCookie(c.Name, c.Value, c.Domain, c.Path);
        cookie.IsHttpOnly = c.HttpOnly;
        cookie.IsSecure = c.Secure;
        cookie.SameSite = c.SameSite switch
        {
            WebShellCookieSameSite.Strict => CoreWebView2CookieSameSiteKind.Strict,
            WebShellCookieSameSite.None => CoreWebView2CookieSameSiteKind.None,
            _ => CoreWebView2CookieSameSiteKind.Lax,
        };
        if (c.Expires is { } expires)
        {
            cookie.Expires = expires.UtcDateTime;
        }

        manager.AddOrUpdateCookie(cookie);
    }

    public void Delete(WebShellCookieDescriptor cookie) =>
        Manager().DeleteCookiesWithDomainAndPath(cookie.Name, cookie.Domain, cookie.Path);

    public void DeleteAll() => Manager().DeleteAllCookies();

    private CoreWebView2CookieManager Manager() =>
        (_core() ?? throw new InvalidOperationException("WebView2 is not running.")).CookieManager;

    private static WebShellCookieDescriptor ToDescriptor(CoreWebView2Cookie c) => new(
        c.Name,
        c.Value,
        c.Domain,
        c.Path,
        c.IsSession ? null : new DateTimeOffset(c.Expires.ToUniversalTime(), TimeSpan.Zero),
        c.IsSecure,
        c.IsHttpOnly,
        c.SameSite switch
        {
            CoreWebView2CookieSameSiteKind.Strict => WebShellCookieSameSite.Strict,
            CoreWebView2CookieSameSiteKind.None => WebShellCookieSameSite.None,
            _ => WebShellCookieSameSite.Lax,
        });
}

/// <summary>
/// The tray's DPAPI session behind <see cref="IWebShellTraySession"/>. Reads are in-memory; the conditional
/// writes (DPAPI encryption and file I/O) run on the thread pool so a slow disk never blocks the UI thread.
/// </summary>
internal sealed class TraySessionAdapter : IWebShellTraySession
{
    private readonly Func<OrangeHubHttpClient?> _http;

    public TraySessionAdapter(Func<OrangeHubHttpClient?> http) => _http = http;

    public SessionStateSnapshot Read() => _http()?.GetSessionState() ?? SessionStateSnapshot.None;

    public Task<bool> TryPersistAsync(SessionStateSnapshot read, IReadOnlyList<StoredCookie> sessionCookies)
    {
        var http = _http() ?? throw new InvalidOperationException("No tray session.");
        return Task.Run(() => http.TryReplaceSessionCookies(read, WebShellCookieBridge.SessionCookieNames, sessionCookies));
    }

    public Task<bool> TryClearAsync(long epoch)
    {
        var http = _http() ?? throw new InvalidOperationException("No tray session.");
        return Task.Run(() => http.TryClearSession(epoch));
    }
}
