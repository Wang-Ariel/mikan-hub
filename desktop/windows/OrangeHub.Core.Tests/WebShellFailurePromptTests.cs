using System.Runtime.InteropServices;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellFailurePromptTests
{
    [Fact]
    public void LoadFailure_OffersRetryBrowserAndCancel_WithCancelAsDefault()
    {
        var prompt = WebShellFailurePrompt.Create(WebShellAvailability.Failed(WebShellFailureKind.NavigationFailed, "x").Failure!);
        Assert.Equal(new[] { "重试", "用系统浏览器打开", "取消" }, prompt.Options.Select(o => o.Label).ToArray());
        Assert.Equal(2, prompt.DefaultOptionIndex);
        Assert.Null(prompt.ChoiceFor(-1));
        Assert.Equal(WebShellFallbackAction.Retry, prompt.ChoiceFor(0));
        Assert.Equal("Mikan Hub 页面加载失败", prompt.Heading);
    }

    [Theory]
    [InlineData(true, "Unknown", 200, false)]
    [InlineData(false, "OperationCanceled", 0, false)]
    [InlineData(false, "ConnectionAborted", 0, false)]
    [InlineData(false, "Unknown", 404, false)]
    [InlineData(false, "CannotConnect", 0, true)]
    [InlineData(false, "HostNameNotResolved", 0, true)]
    [InlineData(false, "Timeout", 0, true)]
    [InlineData(false, "CertificateIsInvalid", 0, true)]
    [InlineData(false, "Unknown", 502, true)]
    [InlineData(true, "Unknown", 503, true)]
    public void LoadFailures_AreClassified(bool isSuccess, string status, int http, bool isFailure)
    {
        var failure = WebShellNavigationFailurePolicy.Classify(isSuccess, status, http);
        Assert.Equal(isFailure, failure is not null);
        if (failure is not null)
        {
            Assert.Equal(WebShellFailureKind.NavigationFailed, failure.Kind);
            Assert.True(failure.RequiresUserChoice);
        }
    }

    [Theory]
    [InlineData(WebShellFailureKind.RuntimeUnavailable)]
    [InlineData(WebShellFailureKind.CoreWebView2InitFailed)]
    [InlineData(WebShellFailureKind.UserDataFolderNotWritable)]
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
