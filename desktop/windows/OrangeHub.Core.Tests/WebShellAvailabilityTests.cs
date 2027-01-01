using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellAvailabilityTests
{
    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void MissingRuntime_IsNeverSilentSuccess(string? version)
    {
        var result = WebShellAvailability.FromRuntimeProbe(version);

        Assert.False(result.IsAvailable);
        Assert.NotNull(result.Failure);
        Assert.Equal(WebShellFailureKind.RuntimeUnavailable, result.Failure!.Kind);
        Assert.Contains(WebShellFallbackAction.OpenInSystemBrowser, result.Failure.FallbackActions);
        Assert.True(result.Failure.RequiresUserChoice);
    }

    [Fact]
    public void RuntimeProbeException_IsRuntimeUnavailableWithDetail()
    {
        var result = WebShellAvailability.FromRuntimeProbe("120.0", new InvalidOperationException("boom"));

        Assert.False(result.IsAvailable);
        Assert.Equal(WebShellFailureKind.RuntimeUnavailable, result.Failure!.Kind);
        Assert.Contains("boom", result.Failure.TechnicalDetail);
    }

    [Fact]
    public void RuntimePresent_IsAvailable()
    {
        var result = WebShellAvailability.FromRuntimeProbe("159.0.4402.78");

        Assert.True(result.IsAvailable);
        Assert.Null(result.Failure);
    }

    [Theory]
    [InlineData(WebShellFailureKind.RuntimeUnavailable)]
    [InlineData(WebShellFailureKind.CoreWebView2InitFailed)]
    [InlineData(WebShellFailureKind.UserDataFolderNotWritable)]
    [InlineData(WebShellFailureKind.NavigationFailed)]
    public void EveryFailureKind_HasChineseMessageAndBrowserFallback(WebShellFailureKind kind)
    {
        var result = WebShellAvailability.Failed(kind);

        Assert.False(result.IsAvailable);
        Assert.Equal(kind, result.Failure!.Kind);
        Assert.Contains("系统浏览器", result.Failure.UserMessage);
        Assert.False(string.IsNullOrWhiteSpace(result.Failure.TechnicalDetail));
        Assert.Equal(
            kind == WebShellFailureKind.NavigationFailed
                ? new[] { WebShellFallbackAction.Retry, WebShellFallbackAction.OpenInSystemBrowser }
                : new[] { WebShellFallbackAction.OpenInSystemBrowser },
            result.Failure.FallbackActions);
    }

    [Fact]
    public void FromException_KeepsKindAndExceptionDetail()
    {
        var result = WebShellAvailability.FromException(
            WebShellFailureKind.UserDataFolderNotWritable, new UnauthorizedAccessException("denied"));

        Assert.False(result.IsAvailable);
        Assert.Equal(WebShellFailureKind.UserDataFolderNotWritable, result.Failure!.Kind);
        Assert.Contains("UnauthorizedAccessException", result.Failure.TechnicalDetail);
        Assert.Contains("denied", result.Failure.TechnicalDetail);
    }
}
