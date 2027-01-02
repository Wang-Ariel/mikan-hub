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

    // ---- what the page did with the session: held, renewed (candidate), or left (review R4-03) ----

    private static WebShellPageSession Classify(StoredCookie[] injected, params StoredCookie[] web) =>
        Https.Classify(injected, web.Select(W).ToArray(), Now);

    [Fact]
    public void NewValue_InTheSameScope_IsARenewalCandidate_InTrayForm()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var state = Classify(new[] { a }, a with { Domain = ".hub.mikanhub.local", Value = "A2", ExpiresUtc = Now.AddDays(30) });
        Assert.Equal(WebShellPageSessionKind.Renewed, state.Kind);
        Assert.False(state.OnlyExpiryChanged);
        var renewed = Assert.Single(state.Cookies);
        Assert.Equal(("A2", "hub.mikanhub.local", Now.AddDays(30)), (renewed.Value, renewed.Domain, renewed.ExpiresUtc));
    }

    [Fact]
    public void LaterExpiry_SameValue_IsAnExpiryOnlyRenewal_SubSecondDriftIsNot()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var later = Classify(new[] { a }, a with { ExpiresUtc = Now.AddDays(30) });
        Assert.Equal(WebShellPageSessionKind.Renewed, later.Kind);
        Assert.True(later.OnlyExpiryChanged);
        Assert.Equal(WebShellPageSessionKind.Held, Classify(new[] { a }, a with { ExpiresUtc = Now.AddDays(1).AddMilliseconds(400) }).Kind);
    }

    [Fact]
    public void DroppingHttpOnlyOrSecure_IsALeave_NotARenewal()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1), secure: true) with { HttpOnly = true };
        Assert.Equal(WebShellPageSessionKind.Left, Classify(new[] { a }, a with { Value = "A2", HttpOnly = false }).Kind);
        Assert.Equal(WebShellPageSessionKind.Left, Classify(new[] { a }, a with { Value = "A2", Secure = false }).Kind);
    }

    [Fact]
    public void ParentDomainOrMissing_IsALeave()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.Equal(WebShellPageSessionKind.Left, Classify(new[] { a }, a with { Domain = ".mikanhub.local", Value = "A2" }).Kind);
        Assert.Equal(WebShellPageSessionKind.Left, Classify(new[] { a }).Kind);
    }

    [Fact]
    public void ExtraPageCookies_LeaveTheSessionHeld()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.Equal(WebShellPageSessionKind.Held, Classify(new[] { a }, a, C("refresh_token", "R", path: "/api/auth/token"), C("family_ui", "2")).Kind);
    }

    // ---- PageHoldsSession: only the exact injected cookies count as held ----

    private static bool Holds(StoredCookie[] injected, params StoredCookie[] web) =>
        Https.PageHoldsSession(injected, web.Select(W).ToArray(), Now);

    [Fact]
    public void InjectedCookieUnchanged_IsHeld()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.True(Holds(new[] { a }, a));
    }

    [Fact]
    public void InjectedHostOnlyCookie_ReadBackAsDotDomain_OrWithSubSecondDrift_IsHeld()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.True(Holds(new[] { a }, a with { Domain = ".hub.mikanhub.local", ExpiresUtc = Now.AddDays(1).AddMilliseconds(400) }));
    }

    [Fact]
    public void CookieGone_IsNotHeld() =>
        Assert.False(Holds(new[] { C(Sid, "A", exp: Now.AddDays(1)) }));

    [Fact]
    public void AnotherValue_IsNotHeld()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.False(Holds(new[] { a }, a with { Value = "OTHER-ACCOUNT" }));
    }

    [Fact]
    public void ExpiredOrOtherHostOrParentDomainCopies_AreNotHeld()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.False(Holds(new[] { a }, a with { ExpiresUtc = Now.AddSeconds(-5) }));
        Assert.False(Holds(new[] { a }, a with { Domain = "evil.example.com" }));
        Assert.False(Holds(new[] { a }, a with { Domain = ".mikanhub.local" }));
    }

    [Fact]
    public void EveryInjectedCookieMustBeHeld()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var r = C("refresh_token", "R", exp: Now.AddDays(1));
        Assert.True(Holds(new[] { a, r }, a, r));
        Assert.False(Holds(new[] { a, r }, a));
    }

    [Fact]
    public void ExtraPageCookies_IncludingAPathScopedRefreshToken_DoNotMatter()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.True(Holds(new[] { a }, a, C("refresh_token", "R", path: "/api/auth/token"), C("family_ui", "2"), C("ad", domain: "tracker.example.com")));
    }

    [Fact]
    public void NothingInjected_IsNeverHeld() =>
        Assert.False(Holds(Array.Empty<StoredCookie>(), C(Sid, "A")));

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
