using System.Runtime.InteropServices;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellFailurePromptTests
{
    [Theory]
    [InlineData(WebShellFailureKind.RuntimeUnavailable)]
    [InlineData(WebShellFailureKind.CoreWebView2InitFailed)]
    [InlineData(WebShellFailureKind.UserDataFolderNotWritable)]
    [InlineData(WebShellFailureKind.NavigationFailed)]
    public void Prompt_OffersBrowserAndCancel_WithCancelAsDefault(WebShellFailureKind kind)
    {
        var failure = WebShellAvailability.Failed(kind, "detail-x").Failure!;
        var prompt = WebShellFailurePrompt.Create(failure);

        Assert.Equal(new[] { "用系统浏览器打开", "取消" }, prompt.Options.Select(o => o.Label).ToArray());
        Assert.Equal(1, prompt.DefaultOptionIndex);
        Assert.Null(prompt.ChoiceFor(prompt.DefaultOptionIndex));
        Assert.Equal(failure.UserMessage, prompt.Message);
        Assert.Contains("detail-x", prompt.TechnicalDetail);
    }

    [Fact]
    public void RuntimeMissing_HasChineseHeadingAndReason()
    {
        var prompt = WebShellFailurePrompt.Create(WebShellAvailability.FromRuntimeProbe(null).Failure!);
        Assert.Equal("缺少 WebView2 运行时", prompt.Heading);
        Assert.Contains("WebView2 运行时", prompt.Message);
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(1)]
    [InlineData(7)]
    public void ClosingOrCancel_NeverFallsBack(int index)
    {
        var prompt = WebShellFailurePrompt.Create(WebShellAvailability.FromRuntimeProbe(null).Failure!);
        Assert.Null(prompt.ChoiceFor(index));
    }

    [Fact]
    public void OnlyExplicitClick_OpensBrowser()
    {
        var prompt = WebShellFailurePrompt.Create(WebShellAvailability.FromRuntimeProbe(null).Failure!);
        Assert.Equal(WebShellFallbackAction.OpenInSystemBrowser, prompt.ChoiceFor(0));
    }

    private sealed class WebView2RuntimeNotFoundException : Exception
    {
    }

    [Fact]
    public void Classifier_MapsStartupExceptions()
    {
        Assert.Equal(WebShellFailureKind.RuntimeUnavailable, WebShellFailureClassifier.Classify(new WebView2RuntimeNotFoundException()));
        Assert.Equal(WebShellFailureKind.RuntimeUnavailable, WebShellFailureClassifier.Classify(new COMException("x", unchecked((int)0x80070002))));
        Assert.Equal(WebShellFailureKind.UserDataFolderNotWritable, WebShellFailureClassifier.Classify(new UnauthorizedAccessException()));
        Assert.Equal(WebShellFailureKind.UserDataFolderNotWritable, WebShellFailureClassifier.Classify(new InvalidOperationException("wrap", new IOException("locked"))));
        Assert.Equal(WebShellFailureKind.CoreWebView2InitFailed, WebShellFailureClassifier.Classify(new COMException("x", unchecked((int)0x80004005))));
    }
}
