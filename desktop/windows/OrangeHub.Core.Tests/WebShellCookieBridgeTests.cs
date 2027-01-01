using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellCookieBridgeTests
{
    private const string Sid = "access_token";
    private static readonly DateTimeOffset Now = new(2027, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly WebShellCookieBridge Https = new(new Uri("https://hub.mikanhub.local/"));

    private static StoredCookie C(string name, string value = "v", string domain = "hub.mikanhub.local",
        string path = "/", DateTimeOffset? exp = null, bool secure = false) =>
        new(name, value, domain, path, exp, secure, true);

    private static WebShellCookieDescriptor W(StoredCookie c) =>
        new(c.Name, c.Value, c.Domain, c.Path, c.ExpiresUtc, c.Secure, c.HttpOnly, WebShellCookieSameSite.Lax);

    [Fact]
    public void SameOriginSessionCookie_IsMappedWithLaxDefault()
    {
        var result = Https.ToWebViewCookies(new[] { C(Sid, exp: Now.AddDays(1), secure: true) }, Now);
        var d = Assert.Single(result);
        Assert.Equal(Sid, d.Name);
        Assert.Equal("hub.mikanhub.local", d.Domain);
        Assert.Equal(WebShellCookieSameSite.Lax, d.SameSite);
        Assert.True(d.Secure);
        Assert.True(d.HttpOnly);
    }

    [Theory]
    [InlineData("tracker.example.com")]
    [InlineData(".example.com")]
    [InlineData("other.mikanhub.local")]
    [InlineData("sub.hub.mikanhub.local")]
    [InlineData(".mikanhub.local")]
    [InlineData(".hub.mikanhub.local")]
    [InlineData("hub.mikanhub.local.")]
    public void OnlyHostOnlyCookiesOfTheServerHost_AreInjected(string domain)
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C(Sid, domain: domain) }, Now));
    }

    [Theory]
    [InlineData("sid")]
    [InlineData("family_ui")]
    [InlineData("family_auth_flow")]
    public void AuxiliaryCookies_NeverCrossTheBridge(string name)
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C(name) }, Now));
    }

    [Fact]
    public void RefreshToken_IsASessionCookie()
    {
        Assert.Single(Https.ToWebViewCookies(new[] { C("refresh_token", path: "/") }, Now));
    }

    [Fact]
    public void SecureCookieOnHttpBase_IsDropped()
    {
        var http = new WebShellCookieBridge(new Uri("http://hub.mikanhub.local:8080/"));
        Assert.Empty(http.ToWebViewCookies(new[] { C(Sid, secure: true) }, Now));
        Assert.Single(http.ToWebViewCookies(new[] { C(Sid) }, Now));
    }

    [Fact]
    public void TrailingDotServer_OnlyAcceptsItsOwnHostSpelling()
    {
        var dotted = new WebShellCookieBridge(new Uri("https://hub.mikanhub.local./"));
        Assert.Empty(dotted.ToWebViewCookies(new[] { C(Sid) }, Now));
        Assert.Single(dotted.ToWebViewCookies(new[] { C(Sid, domain: "hub.mikanhub.local.") }, Now));
    }

    [Fact]
    public void ExpiredCookie_IsDropped()
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C(Sid, exp: Now.AddSeconds(-1)) }, Now));
    }

    [Fact]
    public void PathOutsideBaseScope_IsDropped()
    {
        var scoped = new WebShellCookieBridge(new Uri("https://hub.mikanhub.local/app/"));
        Assert.Empty(scoped.ToWebViewCookies(new[] { C(Sid, path: "/other") }, Now));
        Assert.Single(scoped.ToWebViewCookies(new[] { C(Sid, path: "/") }, Now));
        Assert.Single(scoped.ToWebViewCookies(new[] { C(Sid, path: "/app/api") }, Now));
    }

    [Fact]
    public void Unchanged_IsNoChange()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
        Assert.Empty(d.CookiesToPersist);
    }

    [Fact]
    public void RenewedValue_IsWrittenBack_WithoutThirdPartyCookies()
    {
        var s = C(Sid, "old", exp: Now.AddDays(1));
        var renewed = C(Sid, "new", exp: Now.AddDays(7));
        var third = C("ad", domain: "tracker.example.com");
        var d = Https.CompareWithSession(new[] { s }, new[] { W(renewed), W(third) }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, d.Kind);
        var persisted = Assert.Single(d.CookiesToPersist);
        Assert.Equal("new", persisted.Value);
    }

    [Fact]
    public void ThirdPartyOnlyChange_IsNoChange()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s), W(C("ad", domain: "tracker.example.com")) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void MissingSessionCookie_IsSignedOutInWeb()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, Array.Empty<WebShellCookieDescriptor>(), Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
        Assert.Empty(d.CookiesToPersist);
    }

    [Fact]
    public void ExpiredSessionCookieInWeb_IsSignedOutInWeb()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(C(Sid, exp: Now.AddSeconds(-5))) }, Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
    }

    [Fact]
    public void SameNameCookieOnOtherHost_DoesNotCountAsSession()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(C(Sid, domain: "evil.example.com")) }, Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
    }

    [Fact]
    public void NoTraySession_IsNoChange()
    {
        var d = Https.CompareWithSession(Array.Empty<StoredCookie>(), new[] { W(C(Sid)) }, Now);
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
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s with { Domain = ".hub.mikanhub.local" }) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void SubSecondExpiryDrift_IsNoChange()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s with { ExpiresUtc = Now.AddDays(1).AddMilliseconds(400) }) }, Now);
        Assert.Equal(WebShellCookieSyncKind.NoChange, d.Kind);
    }

    [Fact]
    public void RenewedExpiry_IsWrittenBack_InTrayDomainForm()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var d = Https.CompareWithSession(new[] { s }, new[] { W(s with { Domain = ".hub.mikanhub.local", ExpiresUtc = Now.AddDays(30) }) }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, d.Kind);
        var persisted = Assert.Single(d.CookiesToPersist);
        Assert.Equal("hub.mikanhub.local", persisted.Domain);
        Assert.Equal(Now.AddDays(30), persisted.ExpiresUtc);
    }

    [Fact]
    public void AuxiliaryWebCookieChanges_AreIgnored()
    {
        var s = C(Sid, exp: Now.AddDays(1));
        var extra = C("family_ui", "1");
        Assert.Equal(WebShellCookieSyncKind.NoChange, Https.CompareWithSession(new[] { s }, new[] { W(s), W(extra) }, Now).Kind);
        Assert.Equal(WebShellCookieSyncKind.NoChange, Https.CompareWithSession(new[] { s }, new[] { W(s), W(extra with { Value = "2" }) }, Now).Kind);

        var renewed = Https.CompareWithSession(new[] { s }, new[] { W(s with { Value = "new" }), W(extra) }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, renewed.Kind);
        Assert.Equal(Sid, Assert.Single(renewed.CookiesToPersist).Name);
    }

    // ---- three-way reconcile (review W07) ----

    [Fact]
    public void TrayRotation_IsPushedToThePage_NotRolledBack()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var b = a with { Value = "B" };
        var d = Https.Reconcile(new[] { b }, new[] { W(a) }, lastSynced: new[] { a }, Now);
        Assert.Equal(WebShellCookieSyncKind.TrayRenewed, d.Kind);
        Assert.Empty(d.CookiesToPersist);
        Assert.Equal("B", Assert.Single(d.CookiesToPushToWeb!).Value);
        Assert.Equal("B", Assert.Single(d.Agreed!).Value);
    }

    [Fact]
    public void PageRenewal_IsPersisted()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var d = Https.Reconcile(new[] { a }, new[] { W(a with { Value = "C" }) }, lastSynced: new[] { a }, Now);
        Assert.Equal(WebShellCookieSyncKind.Renewed, d.Kind);
        Assert.Equal("C", Assert.Single(d.CookiesToPersist).Value);
        Assert.Null(d.CookiesToPushToWeb);
    }

    [Fact]
    public void BothSidesChanged_IsAConflict_TrayWins()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var d = Https.Reconcile(new[] { a with { Value = "B" } }, new[] { W(a with { Value = "C" }) }, lastSynced: new[] { a }, Now);
        Assert.Equal(WebShellCookieSyncKind.Conflict, d.Kind);
        Assert.Empty(d.CookiesToPersist);
        Assert.Equal("B", Assert.Single(d.CookiesToPushToWeb!).Value);
    }

    [Fact]
    public void ExpiryOnlyRotationByTray_IsPushed()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var d = Https.Reconcile(new[] { a with { ExpiresUtc = Now.AddDays(30) } }, new[] { W(a) }, lastSynced: new[] { a }, Now);
        Assert.Equal(WebShellCookieSyncKind.TrayRenewed, d.Kind);
    }

    [Fact]
    public void SessionCookieGoneFromPage_IsSignOut_EvenWithSnapshot()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var d = Https.Reconcile(new[] { a }, Array.Empty<WebShellCookieDescriptor>(), lastSynced: new[] { a }, Now);
        Assert.Equal(WebShellCookieSyncKind.SignedOutInWeb, d.Kind);
    }

    [Fact]
    public void CookieNewInTray_IsPushed_NotTakenAsSignOut()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var r = C("refresh_token", "R", exp: Now.AddDays(1));
        var d = Https.Reconcile(new[] { a, r }, new[] { W(a) }, lastSynced: new[] { a }, Now);
        Assert.Equal(WebShellCookieSyncKind.TrayRenewed, d.Kind);
        Assert.Equal(2, d.CookiesToPushToWeb!.Count);
    }

    [Fact]
    public void CookiesOutsideOrigin_AreSelectedForDeletion()
    {
        var own = W(C(Sid, exp: Now.AddDays(1)));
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
