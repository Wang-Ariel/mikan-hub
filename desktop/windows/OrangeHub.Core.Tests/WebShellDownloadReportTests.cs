using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellDownloadReportTests
{
    [Fact]
    public void ConfiguredFolder_IsUsed_ElseDownloads()
    {
        var configured = Path.Combine(Path.GetTempPath(), "mikanhub-dl");
        Assert.Equal(configured, WebShellDownloadReport.ChooseFolder(configured));
        Assert.Equal(WebShellDownloadPathPolicy.DefaultDownloadsFolder(), WebShellDownloadReport.ChooseFolder("  "));
        Assert.Equal(WebShellDownloadPathPolicy.DefaultDownloadsFolder(), WebShellDownloadReport.ChooseFolder(null));
    }

    [Fact]
    public void Completed_OffersToOpenFolder()
    {
        var path = Path.Combine(Path.GetTempPath(), "report.pdf");
        var n = WebShellDownloadReport.Completed(path);
        Assert.True(n.NotifyUser);
        Assert.True(n.OfferOpenFolder);
        Assert.Contains("report.pdf", n.Message);
        Assert.Contains("打开所在文件夹", n.Message);
    }

    [Fact]
    public void UserCancel_IsSilent()
    {
        var n = WebShellDownloadReport.Interrupted("a.zip", "UserCanceled");
        Assert.False(n.NotifyUser);
    }

    [Theory]
    [InlineData("FileNoSpace", "磁盘空间不足")]
    [InlineData("NetworkFailed", "网络连接中断")]
    [InlineData("ServerUnauthorized", "登录可能已失效")]
    [InlineData("SomethingNew", "SomethingNew")]
    [InlineData(null, "未知原因")]
    public void Failures_AreAlwaysShown_WithReason(string? reason, string expected)
    {
        var n = WebShellDownloadReport.Interrupted("a.zip", reason);
        Assert.True(n.NotifyUser);
        Assert.False(n.OfferOpenFolder);
        Assert.Contains(expected, n.Message);
        Assert.Contains("「a.zip」", n.Message);
    }
}
