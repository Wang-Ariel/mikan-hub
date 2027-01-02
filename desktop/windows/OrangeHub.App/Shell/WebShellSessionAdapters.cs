using Microsoft.Web.WebView2.Core;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;

namespace OrangeHub.App.Shell;

/// <summary>The WebView2 cookie store behind <see cref="IWebShellCookieJar"/>; every call needs WebView2 running.</summary>
internal sealed class WebViewCookieJar : IWebShellCookieJar
{
    private readonly Func<CoreWebView2?> _core;
    private readonly Func<Task> _freeze;

    /// <param name="freeze">Stops the current page (the main window navigates it to about:blank and waits).</param>
    public WebViewCookieJar(Func<CoreWebView2?> core, Func<Task> freeze)
    {
        _core = core;
        _freeze = freeze;
    }

    public Task FreezeAsync() => _freeze();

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
/// The tray's DPAPI session behind <see cref="IWebShellTraySession"/>. Reads take the published snapshot (no lock,
/// so a slow DPAPI write never blocks the UI thread); the conditional clear runs on the thread pool.
/// </summary>
internal sealed class TraySessionAdapter : IWebShellTraySession
{
    private readonly Func<OrangeHubHttpClient?> _http;

    public TraySessionAdapter(Func<OrangeHubHttpClient?> http) => _http = http;

    public SessionStateSnapshot Read() => _http()?.GetSessionState() ?? SessionStateSnapshot.None;

    public Task<long?> TryClearAsync(long epoch)
    {
        var http = _http() ?? throw new InvalidOperationException("No tray session.");
        return Task.Run(() => http.TryClearSession(epoch));
    }

    public Task<string?> IdentifyAsync(long epoch, Uri origin, IReadOnlyList<StoredCookie> cookies)
    {
        var http = _http() ?? throw new InvalidOperationException("No tray session.");
        return http.IdentifyUserAsync(epoch, origin, cookies);
    }

    public Task<SessionStateSnapshot?> TryRenewAsync(SessionStateSnapshot expected, IReadOnlyList<StoredCookie> renewed)
    {
        var http = _http() ?? throw new InvalidOperationException("No tray session.");
        return Task.Run(() => http.TryRenewSession(expected, renewed));
    }
}
