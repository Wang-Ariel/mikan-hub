using Microsoft.Web.WebView2.Core;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;

namespace OrangeHub.App.Shell;

/// <summary>The WebView2 cookie store behind <see cref="IWebShellCookieJar"/>; a no-op before WebView2 exists.</summary>
internal sealed class WebViewCookieJar : IWebShellCookieJar
{
    private readonly Func<CoreWebView2?> _core;

    public WebViewCookieJar(Func<CoreWebView2?> core) => _core = core;

    public async Task<IReadOnlyList<WebShellCookieDescriptor>> GetAllAsync()
    {
        var core = _core() ?? throw new InvalidOperationException("WebView2 is not running.");
        var cookies = await core.CookieManager.GetCookiesAsync(null);
        return cookies.Select(ToDescriptor).ToList();
    }

    public void Set(WebShellCookieDescriptor c)
    {
        var manager = (_core() ?? throw new InvalidOperationException("WebView2 is not running.")).CookieManager;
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
        _core()?.CookieManager.DeleteCookiesWithDomainAndPath(cookie.Name, cookie.Domain, cookie.Path);

    public void DeleteAll() => _core()?.CookieManager.DeleteAllCookies();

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

/// <summary>The tray's DPAPI session behind <see cref="IWebShellTraySession"/>.</summary>
internal sealed class TraySessionAdapter : IWebShellTraySession
{
    private readonly Func<OrangeHubHttpClient?> _http;

    public TraySessionAdapter(Func<OrangeHubHttpClient?> http) => _http = http;

    public IReadOnlyList<StoredCookie> Current() => _http()?.GetCurrentCookiesSnapshot() ?? Array.Empty<StoredCookie>();

    /// <summary>Replaces renewed cookies by key and keeps every other cookie of the session.</summary>
    public void Persist(IReadOnlyList<StoredCookie> cookies)
    {
        var http = _http() ?? throw new InvalidOperationException("No tray session.");
        var merged = http.GetCurrentCookiesSnapshot()
            .Where(old => !cookies.Any(c => c.Name == old.Name && c.Path == old.Path))
            .Concat(cookies)
            .ToList();
        http.ReplaceAndPersistSessionCookies(merged, http.UserDisplayName);
    }

    public void Clear() => (_http() ?? throw new InvalidOperationException("No tray session.")).ClearSession();
}
