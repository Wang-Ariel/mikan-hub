using System.Text.RegularExpressions;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellResourcePolicyTests
{
    private static readonly WebShellNavigationPolicy Hub = new(new Uri("https://hub.mikanhub.local/"));

    /// <summary>WebView2's filter semantics: a glob over the whole URL, * any run, ? one character.</summary>
    private static bool GlobMatches(string filter, string url) =>
        Regex.IsMatch(url, "^" + Regex.Escape(filter).Replace("\\*", ".*").Replace("\\?", ".") + "$");

    [Fact]
    public void HostFilter_CatchesEveryPortAndScheme_OfTheServerHost()
    {
        var filter = WebShellResourcePolicy.HostFilter(new Uri("https://hub.mikanhub.local/"));
        Assert.Equal("*://hub.mikanhub.local*", filter);
        Assert.True(GlobMatches(filter, "https://hub.mikanhub.local/api/me"));
        Assert.True(GlobMatches(filter, "http://hub.mikanhub.local:8081/img.png"));
        Assert.False(GlobMatches(filter, "https://example.com/"));
    }

    [Theory]
    [InlineData("http://[::1]:8080/", "*://[::1]*", "http://[::1]:9000/x")]
    [InlineData("http://[2001:db8:0:0:0:0:0:1]:8080/", "*://[2001:db8::1]*", "http://[2001:db8::1]:8080/drop")]
    [InlineData("https://[2001:DB8::0001]/", "*://[2001:db8::1]*", "https://[2001:db8::1]/api")]
    public void HostFilter_WritesIPv6HostsTheWayUrlsCarryThem(string origin, string expected, string requestUrl)
    {
        var filter = WebShellResourcePolicy.HostFilter(new Uri(origin));
        Assert.Equal(expected, filter);
        Assert.True(GlobMatches(filter, requestUrl));
    }

    [Theory]
    [InlineData("https://hub.mikanhub.local/drop")]
    [InlineData("https://hub.mikanhub.local/drop/")]
    [InlineData("https://hub.mikanhub.local/DROP?x=1")]
    public void DropPage_IsAnsweredByTheShell_ForEveryRequester(string url)
    {
        // The same URL decision applies to documents, iframes and dedicated, shared or service workers.
        Assert.Equal(WebShellResourceDecision.NoContent, WebShellResourcePolicy.Decide(Hub, url));
    }

    [Theory]
    [InlineData("https://hub.mikanhub.local/api/drop/items")]
    [InlineData("https://hub.mikanhub.local/api/drop/devices?device=e2e")]
    [InlineData("https://hub.mikanhub.local/dropbox")]
    [InlineData("https://hub.mikanhub.local/")]
    [InlineData("https://cdn.example.com/drop")]
    public void OtherRequests_AreAllowed(string url) =>
        Assert.Equal(WebShellResourceDecision.Allow, WebShellResourcePolicy.Decide(Hub, url));

    [Theory]
    [InlineData("http://hub.mikanhub.local/api/me")]
    [InlineData("https://hub.mikanhub.local:8443/drop")]
    public void ServerHostOnAnotherOrigin_IsForbidden(string url) =>
        Assert.Equal(WebShellResourceDecision.Forbid, WebShellResourcePolicy.Decide(Hub, url));

    [Fact]
    public void IPv6Server_SameRules()
    {
        var v6 = new WebShellNavigationPolicy(new Uri("http://[::1]:8080/"));
        Assert.Equal(WebShellResourceDecision.NoContent, WebShellResourcePolicy.Decide(v6, "http://[::1]:8080/drop"));
        Assert.Equal(WebShellResourceDecision.Forbid, WebShellResourcePolicy.Decide(v6, "http://[::1]:9000/img.png"));
        Assert.Equal(WebShellResourceDecision.Allow, WebShellResourcePolicy.Decide(v6, "http://[::1]:8080/api/drop/items"));
    }
}
