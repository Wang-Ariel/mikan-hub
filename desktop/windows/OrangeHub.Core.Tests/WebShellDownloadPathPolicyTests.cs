using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellDownloadPathPolicyTests
{
    [Fact]
    public void ShortStemWithOverlongExtension_IsKeptAsTheStem()
    {
        var name = WebShellDownloadPathPolicy.SanitizeFileName("a." + new string('x', 250));
        Assert.Equal("a", name);
        Assert.True(name.Length <= 200);
    }

    [Fact]
    public void DriveRootFolder_IsAccepted()
    {
        var root = Path.GetPathRoot(Path.GetTempPath())!;
        var target = WebShellDownloadPathPolicy.ResolveTargetPath("report.pdf", root, _ => false);
        Assert.Equal(Path.Combine(root, "report.pdf"), target);
    }

    [Fact]
    public void FolderWithTrailingSeparator_IsAccepted()
    {
        var folder = Path.Combine(Path.GetTempPath(), "mh-dl") + Path.DirectorySeparatorChar;
        Assert.Equal(Path.Combine(Path.GetTempPath(), "mh-dl", "a.txt"), WebShellDownloadPathPolicy.ResolveTargetPath("a.txt", folder, _ => false));
    }

    private static readonly string Root = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Dl");

    [Theory]
    [InlineData("photo.jpg", "photo.jpg")]
    [InlineData(@"..\..\evil.exe", "evil.exe")]
    [InlineData("../../etc/passwd", "passwd")]
    [InlineData("a<b>c:d|e?.txt", "a_b_c_d_e_.txt")]
    [InlineData("CON", "_CON")]
    [InlineData("nul.txt", "_nul.txt")]
    [InlineData("report.pdf. . ", "report.pdf")]
    [InlineData("", "download")]
    [InlineData(null, "download")]
    [InlineData("..", "download")]
    public void Sanitize(string? input, string expected) =>
        Assert.Equal(expected, WebShellDownloadPathPolicy.SanitizeFileName(input));

    [Fact]
    public void Sanitize_TruncatesLongNames() =>
        Assert.True(WebShellDownloadPathPolicy.SanitizeFileName(new string('a', 500) + ".zip").Length <= 200);

    [Fact]
    public void Resolve_DedupesCollisions()
    {
        var taken = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            Path.Combine(Root, "a.txt"),
            Path.Combine(Root, "a (1).txt"),
        };
        var path = WebShellDownloadPathPolicy.ResolveTargetPath("a.txt", Root, taken.Contains);
        Assert.Equal(Path.Combine(Root, "a (2).txt"), path);
    }

    [Fact]
    public void Resolve_StaysInsideFolder()
    {
        var path = WebShellDownloadPathPolicy.ResolveTargetPath(@"..\..\x.bat", Root, _ => false);
        Assert.Equal(Path.GetFullPath(Root), Path.GetDirectoryName(path));
    }

    [Fact]
    public void DefaultFolder_IsDownloads() =>
        Assert.Equal("Downloads", Path.GetFileName(WebShellDownloadPathPolicy.DefaultDownloadsFolder()));
}
