using System.Diagnostics;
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

    [Theory]
    [InlineData("")]
    [InlineData("\\")]
    [InlineData("/")]
    [InlineData("\\\\")]
    public void DefaultDirectory_IsRejected_WhateverTheSpelling(string suffix)
    {
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Default + suffix, Default));
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Default.ToUpperInvariant() + suffix, Default));
    }

    [Fact]
    public void FolderInsideDefaultDirectory_IsRejected()
    {
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Path.Combine(Default, "test"), Default));
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Path.Combine(Default, "..", "mh-default", "x"), Default));
    }

    [Fact]
    public void SiblingWithSamePrefix_IsAllowed()
    {
        Assert.True(DesktopDataLocation.Resolve(Default + "-e2e", Default).IsIsolated);
    }

    [Fact]
    public void JunctionToDefaultDirectory_IsRejected_RealDirectoryIsAllowed()
    {
        var root = Path.Combine(Path.GetTempPath(), "mh-junction-" + Guid.NewGuid().ToString("N"));
        var realDefault = Path.Combine(root, "default");
        var junction = Path.Combine(root, "alias");
        var separate = Path.Combine(root, "separate");
        Directory.CreateDirectory(realDefault);
        Directory.CreateDirectory(separate);
        try
        {
            var mklink = Process.Start(new ProcessStartInfo("cmd.exe")
            {
                ArgumentList = { "/c", "mklink", "/J", junction, realDefault },
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
            })!;
            mklink.WaitForExit();
            Assert.Equal(0, mklink.ExitCode);

            Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(junction, realDefault));
            Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Path.Combine(junction, "not-yet-created"), realDefault));
            Assert.True(DesktopDataLocation.Resolve(separate, realDefault).IsIsolated);
        }
        finally
        {
            if (Directory.Exists(junction))
            {
                Directory.Delete(junction); // removes the link only
            }

            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void Canonicalizer_IsUsedForBothPaths()
    {
        // An alias that a canonicalizer maps onto the default directory is rejected.
        string Map(string p) => p.Replace("alias", "mh-default", StringComparison.OrdinalIgnoreCase);
        Assert.Throws<ArgumentException>(() =>
            DesktopDataLocation.Resolve(Path.Combine(Path.GetTempPath(), "alias"), Default, Map));
    }
}
