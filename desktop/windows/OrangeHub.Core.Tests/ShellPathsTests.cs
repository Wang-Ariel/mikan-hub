using OrangeHub.Core.Config;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class ShellPathsTests
{
    private const string Profile = @"C:\Users\user";

    [Fact]
    public void DescribeDirectory_UsesShortLabelOnlyDirectlyUnderDownloads()
    {
        Assert.Equal(@"下载\MikanHub", ShellPaths.DescribeDirectory(@"C:\Users\user\Downloads\MikanHub", Profile));
        // Pre-rename configs keep saving to the legacy folder: the label must say so.
        Assert.Equal(@"下载\OrangeHub", ShellPaths.DescribeDirectory(@"C:\Users\user\Downloads\OrangeHub\", Profile));
        Assert.Equal(@"D:\Inbox\Drops", ShellPaths.DescribeDirectory(@"D:\Inbox\Drops", Profile));
        Assert.Equal(@"C:\Users\user\Downloads\a\b", ShellPaths.DescribeDirectory(@"C:\Users\user\Downloads\a\b", Profile));
        Assert.Equal(string.Empty, ShellPaths.DescribeDirectory("  ", Profile));
    }

    [Fact]
    public void ExtractExecutablePath_ParsesQuotedAndBareCommands()
    {
        Assert.Equal(@"C:\Apps\Orange Hub\OrangeHub.exe", ShellPaths.ExtractExecutablePath("\"C:\\Apps\\Orange Hub\\OrangeHub.exe\" --send \"%1\""));
        Assert.Equal(@"C:\Apps\MikanHub.exe", ShellPaths.ExtractExecutablePath(@"C:\Apps\MikanHub.exe --send ""%1"""));
        Assert.Null(ShellPaths.ExtractExecutablePath(null));
        Assert.Null(ShellPaths.ExtractExecutablePath("\"unterminated"));
    }

    [Fact]
    public void NeedsRefresh_DetectsRegistrationsPointingAtTheOldExecutable()
    {
        Assert.True(ShellPaths.NeedsRefresh(@"C:\Apps\OrangeHub.exe", @"C:\Apps\MikanHub.exe"));
        Assert.False(ShellPaths.NeedsRefresh(@"c:\apps\MIKANHUB.exe", @"C:\Apps\MikanHub.exe"));
        Assert.False(ShellPaths.NeedsRefresh(null, @"C:\Apps\MikanHub.exe"));
        Assert.False(ShellPaths.NeedsRefresh("", @"C:\Apps\MikanHub.exe"));
    }

    [Fact]
    public void ShouldMigrate_OnlyRepointsLegacyOrVanishedTargets()
    {
        static bool Exists(string _) => true;
        static bool Missing(string _) => false;
        const string current = @"C:\Apps\MikanHub\MikanHub.exe";
        // Pre-rename executable: always migrated, even if the old file is still on disk.
        Assert.True(ShellPaths.ShouldMigrate(@"C:\Apps\OrangeHub\OrangeHub.exe", current, Exists));
        Assert.True(ShellPaths.ShouldMigrate(@"C:\Apps\OrangeHub\orangehub.EXE", current, Missing));
        // Another still-present Mikan Hub install (portable / test build) is left alone.
        Assert.False(ShellPaths.ShouldMigrate(@"D:\Portable\MikanHub.exe", current, Exists));
        // A registration whose target vanished is repaired.
        Assert.True(ShellPaths.ShouldMigrate(@"D:\Portable\MikanHub.exe", current, Missing));
        // Already pointing at the running executable / nothing registered: no-op.
        Assert.False(ShellPaths.ShouldMigrate(current, current, Missing));
        Assert.False(ShellPaths.ShouldMigrate(null, current, Missing));
    }
}
