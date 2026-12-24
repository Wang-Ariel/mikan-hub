using OrangeHub.Core.Config;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class ShellPathsTests
{
    private const string Profile = @"C:\Users\someone";

    [Fact]
    public void DescribeDirectory_UsesShortLabelOnlyDirectlyUnderDownloads()
    {
        Assert.Equal(@"下载\MikanHub", ShellPaths.DescribeDirectory(@"C:\Users\someone\Downloads\MikanHub", Profile));
        // Pre-rename configs keep saving to the legacy folder: the label must say so.
        Assert.Equal(@"下载\OrangeHub", ShellPaths.DescribeDirectory(@"C:\Users\someone\Downloads\OrangeHub\", Profile));
        Assert.Equal(@"D:\Inbox\Drops", ShellPaths.DescribeDirectory(@"D:\Inbox\Drops", Profile));
        Assert.Equal(@"C:\Users\someone\Downloads\a\b", ShellPaths.DescribeDirectory(@"C:\Users\someone\Downloads\a\b", Profile));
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
}
