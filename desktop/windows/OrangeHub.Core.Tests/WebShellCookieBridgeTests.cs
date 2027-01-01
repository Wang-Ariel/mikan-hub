using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellCookieBridgeTests
{
    private static readonly DateTimeOffset Now = new(2027, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly WebShellCookieBridge Https = new(new Uri("https://hub.mikanhub.local/"));

    private static StoredCookie C(string name, string value = "v", string domain = "hub.mikanhub.local",
        string path = "/", DateTimeOffset? exp = null, bool secure = false) =>
        new(name, value, domain, path, exp, secure, true);

    private static WebShellCookieDescriptor W(StoredCookie c) =>
        new(c.Name, c.Value, c.Domain, c.Path, c.ExpiresUtc, c.Secure, c.HttpOnly, WebShellCookieSameSite.Lax);

    [Fact]
    public void SameOriginCookie_IsMappedWithLaxDefault()
    {
        var result = Https.ToWebViewCookies(new[] { C("sid", exp: Now.AddDays(1), secure: true) }, Now);
        var d = Assert.Single(result);
        Assert.Equal("sid", d.Name);
        Assert.Equal(WebShellCookieSameSite.Lax, d.SameSite);
        Assert.True(d.Secure);
        Assert.True(d.HttpOnly);
    }

    [Theory]
    [InlineData("tracker.example.com")]
    [InlineData(".example.com")]
    [InlineData("other.mikanhub.local")]
    [InlineData("sub.hub.mikanhub.local")]
    public void ThirdPartyOrCrossOriginCookies_AreDropped(string domain)
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C("x", domain: domain) }, Now));
    }

    [Fact]
    public void ParentDomainCookie_AppliesToHost()
    {
        Assert.Single(Https.ToWebViewCookies(new[] { C("x", domain: ".mikanhub.local") }, Now));
    }

    [Fact]
    public void SecureCookieOnHttpBase_IsDropped()
    {
        var http = new WebShellCookieBridge(new Uri("http://hub.mikanhub.local:8080/"));
        Assert.Empty(http.ToWebViewCookies(new[] { C("sid", secure: true) }, Now));
        Assert.Single(http.ToWebViewCookies(new[] { C("sid") }, Now));
    }

    [Fact]
    public void ExpiredCookie_IsDropped()
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C("sid", exp: Now.AddSeconds(-1)) }, Now));
    }

    [Fact]
    public void PathOutsideBaseScope_IsDropped()
    {
        var scoped = new WebShellCookieBridge(new Uri("https://hub.mikanhub.local/app/"));
        Assert.Empty(scoped.ToWebViewCookies(new[] { C("x", path: "/other") }, Now));
        Assert.Single(scoped.ToWebViewCookies(new[] { C("x", path: "/") }, Now));
        Assert.Single(scoped.ToWebViewCookies(new[] { C("x", path: "/app/api") }, Now));
    }

    [Fact]
    public void Unchanged_IsNoChange()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
        Assert.Empty(d.CookiesToPersist);
    }

    [Fact]
    public void RenewedValue_IsWrittenBack_WithoutThirdPartyCookies()
    {
        var s = C("sid", "old", exp: Now.AddDays(1));
        var renewed = C("sid", "new", exp: Now.AddDays(7));
        var third = C("ad", domain: "tracker.example.com");
        var d = Https.CompareWithSession(new[] { s }, new[] { W(renewed), W(third) }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, d.Kind);
        var persisted = Assert.Single(d.CookiesToPersist);
        Assert.Equal("new", persisted.Value);
    }

    [Fact]
    public void ThirdPartyOnlyChange_IsNoChange()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s), W(C("ad", domain: "tracker.example.com")) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void MissingSessionCookie_IsSignedOutInWeb()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, Array.Empty<WebShellCookieDescriptor>(), Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
        Assert.Empty(d.CookiesToPersist);
    }

    [Fact]
    public void ExpiredSessionCookieInWeb_IsSignedOutInWeb()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(C("sid", exp: Now.AddSeconds(-5))) }, Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
    }

    [Fact]
    public void SameNameCookieOnOtherHost_DoesNotCountAsSession()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(C("sid", domain: "evil.example.com")) }, Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
    }

    [Fact]
    public void NoTraySession_IsNoChange()
    {
        var d = Https.CompareWithSession(Array.Empty<StoredCookie>(), new[] { W(C("sid")) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void TraySignOut_ClearsWebViewSession()
    {
        Assert.Equal(WebShellCookieSyncKind.ClearWebViewSession, Https.OnTraySignedOut().Kind);
    }

    [Fact]
    public void InjectedHostOnlyCookie_ReadBackAsDotDomain_IsNoChange()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s with { Domain = ".hub.mikanhub.local" }) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void SubSecondExpiryDrift_IsNoChange()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s with { ExpiresUtc = Now.AddDays(1).AddMilliseconds(400) }) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void RenewedExpiry_IsWrittenBack_InTrayDomainForm()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s with { Domain = ".hub.mikanhub.local", ExpiresUtc = Now.AddDays(30) }) }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, d.Kind);
        var persisted = Assert.Single(d.CookiesToPersist);
        Assert.Equal("hub.mikanhub.local", persisted.Domain);
        Assert.Equal(Now.AddDays(30), persisted.ExpiresUtc);
    }

    [Fact]
    public void ExtraSameOriginWebCookie_IsNeverPersisted_NorCountsAsSession()
    {
        var s = C("sid", exp: Now.AddDays(1));
        var extra = C("family_ui", "1");
        var withExtra = Https.CompareWithSession(new[] { s }, new[] { W(s), W(extra) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, withExtra.Kind);

        var renewed = Https.CompareWithSession(new[] { s }, new[] { W(s with { Value = "new" }), W(extra) }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, renewed.Kind);
        Assert.Equal("sid", Assert.Single(renewed.CookiesToPersist).Name);
    }

    [Fact]
    public void CookiesOutsideOrigin_AreSelectedForDeletion()
    {
        var own = W(C("sid", exp: Now.AddDays(1)));
        var parent = W(C("pref", domain: ".mikanhub.local"));
        var tracker = W(C("ad", domain: ".tracker.example.com"));
        var other = W(C("x", domain: "other.mikanhub.local"));
        var expired = W(C("old", exp: Now.AddMinutes(-1)));
        var selected = Https.SelectCookiesOutsideOrigin(new[] { own, parent, tracker, other, expired }, Now);
        Assert.Equal(new[] { "ad", "x", "old" }, selected.Select(c => c.Name).ToArray());
    }

    [Fact]
    public void NonHttpBase_IsRejected()
    {
        Assert.Throws<ArgumentException>(() => new WebShellCookieBridge(new Uri("file:///c:/x")));
    }
}
