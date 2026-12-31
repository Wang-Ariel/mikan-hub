using OrangeHub.Core.Config;
using Xunit;

namespace OrangeHub.Core.Tests;

public class DesktopDataLocationTests
{
    private static readonly string Default = Path.Combine(Path.GetTempPath(), "mh-default");
    private static readonly string Isolated = Path.Combine(Path.GetTempPath(), "mh-isolated");

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void Unset_UsesDefaultWithoutSuffix(string? value)
    {
        var location = DesktopDataLocation.Resolve(value, Default);
        Assert.False(location.IsIsolated);
        Assert.Equal(Default, location.DataDirectory);
        Assert.Equal(string.Empty, location.InstanceNameSuffix);
    }

    [Fact]
    public void Override_IsolatesAllSubPathsAndInstanceNames()
    {
        var location = DesktopDataLocation.Resolve(Isolated, Default);
        Assert.True(location.IsIsolated);
        Assert.StartsWith(Isolated, location.WebViewUserDataFolder);
        Assert.StartsWith(Isolated, location.LogsDirectory);
        Assert.NotEqual(string.Empty, location.InstanceNameSuffix);
        Assert.NotEqual(DesktopDataLocation.Resolve(Isolated + "2", Default).InstanceNameSuffix, location.InstanceNameSuffix);
    }

    [Fact]
    public void RelativeOverride_IsRejectedExplicitly()
        => Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve("relative/dir", Default));
}
