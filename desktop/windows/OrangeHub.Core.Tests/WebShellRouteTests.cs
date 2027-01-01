using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellRouteTests
{
    private static readonly Uri Server = new("https://hub.example.com/");

    [Theory]
    [InlineData(null, "https://hub.example.com/")]
    [InlineData("", "https://hub.example.com/")]
    [InlineData("/", "https://hub.example.com/")]
    [InlineData("/drop", "https://hub.example.com/drop")]
    [InlineData("/?tab=photos", "https://hub.example.com/?tab=photos")]
    [InlineData("?tab=mine", "https://hub.example.com/?tab=mine")]
    [InlineData("/family/x#y", "https://hub.example.com/family/x#y")]
    public void RelativeRoutes_ResolveOnServerOrigin(string? route, string expected) =>
        Assert.Equal(expected, WebShellRoute.Resolve(Server, route).AbsoluteUri);

    [Fact]
    public void ServerPath_IsIgnored_RouteIsSiteRelative() =>
        Assert.Equal("https://hub.example.com/drop", WebShellRoute.Resolve(new Uri("https://hub.example.com/base/"), "/drop").AbsoluteUri);

    [Theory]
    [InlineData("https://evil.example/")]
    [InlineData("//evil.example/x")]
    [InlineData("/\\evil.example")]
    [InlineData("\\\\evil.example\\x")]
    [InlineData("javascript:alert(1)")]
    [InlineData("drop")]
    [InlineData("/dr\nop")]
    public void UnsafeRoutes_AreRejected(string route)
    {
        Assert.False(WebShellRoute.TryNormalize(route, out _));
        Assert.Throws<ArgumentException>(() => WebShellRoute.Resolve(Server, route));
    }
}
