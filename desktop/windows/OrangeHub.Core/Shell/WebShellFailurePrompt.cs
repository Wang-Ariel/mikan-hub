namespace OrangeHub.Core.Shell;

/// <summary>One button of the failure dialog; <see cref="Fallback"/> is null for 取消.</summary>
public sealed record WebShellPromptOption(string Label, WebShellFallbackAction? Fallback);

/// <summary>
/// Content of the explicit dialog shown when the main window cannot start. The user must pick a fallback;
/// cancel is the default button, and closing the dialog (Esc, ×) also means cancel, so nothing ever
/// switches to the system browser without an explicit click.
/// </summary>
public sealed record WebShellFailurePrompt(
    string Caption,
    string Heading,
    string Message,
    string TechnicalDetail,
    IReadOnlyList<WebShellPromptOption> Options,
    int DefaultOptionIndex)
{
    public const string OpenInBrowserLabel = "用系统浏览器打开";
    public const string RetryLabel = "重试";
    public const string CancelLabel = "取消";

    public static WebShellFailurePrompt Create(WebShellFailure failure)
    {
        ArgumentNullException.ThrowIfNull(failure);
        var options = new List<WebShellPromptOption>();
        foreach (var fallback in failure.FallbackActions)
        {
            options.Add(fallback switch
            {
                WebShellFallbackAction.OpenInSystemBrowser => new WebShellPromptOption(OpenInBrowserLabel, fallback),
                WebShellFallbackAction.Retry => new WebShellPromptOption(RetryLabel, fallback),
                _ => throw new ArgumentOutOfRangeException(nameof(failure), fallback, null),
            });
        }

        options.Add(new WebShellPromptOption(CancelLabel, null));
        var heading = failure.Kind switch
        {
            WebShellFailureKind.RuntimeUnavailable => "缺少 WebView2 运行时",
            WebShellFailureKind.NavigationFailed => "Mikan Hub 页面加载失败",
            _ => "无法在客户端内打开 Mikan Hub",
        };
        return new WebShellFailurePrompt(
            "Mikan Hub",
            heading,
            failure.UserMessage,
            $"技术信息：{failure.TechnicalDetail}",
            options,
            options.Count - 1);
    }

    /// <summary>Maps the clicked option (index into <see cref="Options"/>; -1 or out of range = dialog closed) to a fallback.</summary>
    public WebShellFallbackAction? ChoiceFor(int optionIndex) =>
        optionIndex >= 0 && optionIndex < Options.Count ? Options[optionIndex].Fallback : null;
}

/// <summary>
/// Decides whether a finished top-level navigation in the shell failed in a way the user must see.
/// Statuses are CoreWebView2WebErrorStatus names. Cancelled navigations (the shell's own cancels, a newer
/// navigation) and aborted ones (a navigation that turned into a download) are not failures; an HTTP 4xx page
/// is shown by the server itself. Network, TLS and HTTP 5xx errors are failures.
/// </summary>
public static class WebShellNavigationFailurePolicy
{
    public static WebShellFailure? Classify(bool isSuccess, string? webErrorStatus, int httpStatusCode)
    {
        if (isSuccess && httpStatusCode < 500)
        {
            return null;
        }

        var status = webErrorStatus ?? string.Empty;
        if (status is "OperationCanceled" or "ConnectionAborted")
        {
            return null;
        }

        if (httpStatusCode is >= 400 and < 500 && status is "" or "Unknown")
        {
            return null;
        }

        var detail = httpStatusCode > 0 ? $"{status} (HTTP {httpStatusCode})" : status;
        return WebShellAvailability.Failed(WebShellFailureKind.NavigationFailed, string.IsNullOrWhiteSpace(detail) ? null : detail).Failure;
    }
}

/// <summary>Maps an exception from starting WebView2 to a failure kind.</summary>
public static class WebShellFailureClassifier
{
    private const int HResultFileNotFound = unchecked((int)0x80070002);

    public static WebShellFailureKind Classify(Exception exception)
    {
        ArgumentNullException.ThrowIfNull(exception);
        for (var e = exception; e is not null; e = e.InnerException)
        {
            if (e.GetType().Name == "WebView2RuntimeNotFoundException" || e.HResult == HResultFileNotFound)
            {
                return WebShellFailureKind.RuntimeUnavailable;
            }

            if (e is UnauthorizedAccessException or IOException)
            {
                return WebShellFailureKind.UserDataFolderNotWritable;
            }
        }

        return WebShellFailureKind.CoreWebView2InitFailed;
    }
}
