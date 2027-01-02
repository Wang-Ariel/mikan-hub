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

    // ---- identity that cannot be confirmed (review R2-07) ----

    private static DesktopDataLocation.PathProbe Dir => new(DesktopDataLocation.PathKind.Directory);

    private static DesktopDataLocation.PathProbe Missing => new(DesktopDataLocation.PathKind.Missing);

    private static Func<string, string> Canonical(Func<string, DesktopDataLocation.PathProbe> probe, Func<string, string>? final = null) =>
        p => DesktopDataLocation.CanonicalPath(p, probe, final ?? (d => d));

    [Fact]
    public void ExistingFolderThatCannotBeResolved_RefusesIsolation()
    {
        var resolve = Canonical(_ => Dir, _ => throw new DirectoryIdentityException("cannot open"));
        var ex = Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Isolated, Default, resolve));
        Assert.Contains("拒绝以隔离模式启动", ex.Message);
        Assert.IsType<DirectoryIdentityException>(ex.InnerException);
    }

    [Fact]
    public void FolderThatCannotBeInspected_IsNotTakenAsMissing()
    {
        // Access denied on a folder of the path: it might be a link to the default directory.
        var resolve = Canonical(p => p.EndsWith("mh-isolated", StringComparison.OrdinalIgnoreCase)
            ? new DesktopDataLocation.PathProbe(DesktopDataLocation.PathKind.Inaccessible, 5)
            : Dir);
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Isolated, Default, resolve));
    }

    [Fact]
    public void FileOnThePath_RefusesIsolation()
    {
        var resolve = Canonical(p => p.EndsWith("mh-isolated", StringComparison.OrdinalIgnoreCase)
            ? new DesktopDataLocation.PathProbe(DesktopDataLocation.PathKind.NotADirectory)
            : Dir);
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Isolated, Default, resolve));
    }

    [Fact]
    public void PathWithoutAnyExistingFolder_RefusesIsolation()
    {
        Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Isolated, Default, Canonical(_ => Missing)));
    }

    [Fact]
    public void MissingTail_UnderAResolvedFolder_IsFine()
    {
        var temp = Path.TrimEndingDirectorySeparator(Path.GetTempPath());
        var resolve = Canonical(
            p => string.Equals(p, temp, StringComparison.OrdinalIgnoreCase) ? Dir : Missing,
            d => @"X:\resolved");
        var location = DesktopDataLocation.Resolve(Path.Combine(Isolated, "sub"), Default, resolve);
        Assert.True(location.IsIsolated);
        Assert.Equal(@"X:\resolved\mh-isolated\sub", location.IdentityPath);
    }

    [Fact]
    public void InstanceNames_FollowTheResolvedIdentity_NotTheSpelling()
    {
        string Map(string p) => p.Replace("alias", "mh-isolated", StringComparison.OrdinalIgnoreCase);
        var viaAlias = DesktopDataLocation.Resolve(Path.Combine(Path.GetTempPath(), "alias"), Default, Map);
        var direct = DesktopDataLocation.Resolve(Isolated, Default, Map);
        Assert.Equal(direct.InstanceNameSuffix, viaAlias.InstanceNameSuffix);
    }

    [Fact]
    public void UnavailableDrive_RefusesIsolation()
    {
        var used = DriveInfo.GetDrives().Select(d => char.ToUpperInvariant(d.Name[0])).ToHashSet();
        var free = Enumerable.Range('D', 'Z' - 'D' + 1).Select(c => (char)c).First(c => !used.Contains(c));
        var ex = Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve($@"{free}:\mikanhub-e2e", Default));
        Assert.IsType<DirectoryIdentityException>(ex.InnerException);
    }

    [Fact]
    public void JunctionWhoseTargetIsGone_RefusesIsolation()
    {
        var root = Path.Combine(Path.GetTempPath(), "mh-dangling-" + Guid.NewGuid().ToString("N"));
        var target = Path.Combine(root, "target");
        var junction = Path.Combine(root, "alias");
        Directory.CreateDirectory(target);
        try
        {
            var mklink = Process.Start(new ProcessStartInfo("cmd.exe")
            {
                ArgumentList = { "/c", "mklink", "/J", junction, target },
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
            })!;
            mklink.WaitForExit();
            Assert.Equal(0, mklink.ExitCode);
            Directory.Delete(target);

            var ex = Assert.Throws<ArgumentException>(() => DesktopDataLocation.Resolve(Path.Combine(junction, "data"), Default));
            Assert.IsType<DirectoryIdentityException>(ex.InnerException);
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
