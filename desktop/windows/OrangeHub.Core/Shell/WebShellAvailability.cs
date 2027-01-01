namespace OrangeHub.Core.Shell;

/// <summary>Why the embedded web shell could not be shown.</summary>
public enum WebShellFailureKind
{
    /// <summary>The WebView2 Runtime is not installed or cannot be located.</summary>
    RuntimeUnavailable,

    /// <summary>CoreWebView2 failed to initialize.</summary>
    CoreWebView2InitFailed,

    /// <summary>The WebView2 user data folder cannot be created or written.</summary>
    UserDataFolderNotWritable,

    /// <summary>A navigation inside the shell failed.</summary>
    NavigationFailed,
}

/// <summary>Fallback actions offered to the user; none is ever applied automatically.</summary>
public enum WebShellFallbackAction
{
    /// <summary>Open the server URL in the system default browser.</summary>
    OpenInSystemBrowser,

    /// <summary>Try the same page again in the shell.</summary>
    Retry,
}

/// <summary>An explicit, user-facing failure of the web shell.</summary>
public sealed record WebShellFailure(
    WebShellFailureKind Kind,
    string UserMessage,
    string TechnicalDetail,
    IReadOnlyList<WebShellFallbackAction> FallbackActions)
{
    /// <summary>Fallbacks must be chosen by the user; the shell never switches on its own.</summary>
    public bool RequiresUserChoice => true;
}

/// <summary>Result of checking or starting the web shell: either available or an explicit failure.</summary>
public sealed record WebShellAvailability
{
    private WebShellAvailability(WebShellFailure? failure) => Failure = failure;

    /// <summary>The failure, or null when the shell is available.</summary>
    public WebShellFailure? Failure { get; }

    /// <summary>True only when no failure was recorded.</summary>
    public bool IsAvailable => Failure is null;

    /// <summary>The shell is available.</summary>
    public static WebShellAvailability Available { get; } = new((WebShellFailure?)null);

    /// <summary>Builds an explicit failure result with a Chinese user message and the browser fallback.</summary>
    public static WebShellAvailability Failed(WebShellFailureKind kind, string? technicalDetail = null)
        => new(CreateFailure(kind, technicalDetail));

    /// <summary>Maps an exception raised while starting WebView2 to an explicit failure.</summary>
    public static WebShellAvailability FromException(WebShellFailureKind kind, Exception exception)
    {
        ArgumentNullException.ThrowIfNull(exception);
        return Failed(kind, $"{exception.GetType().Name}: {exception.Message}");
    }

    /// <summary>
    /// Maps the result of probing the WebView2 Runtime version. A null/empty version or a probe
    /// exception is RuntimeUnavailable; it is never reported as available.
    /// </summary>
    public static WebShellAvailability FromRuntimeProbe(string? runtimeVersion, Exception? probeError = null)
    {
        if (probeError is not null)
        {
            return FromException(WebShellFailureKind.RuntimeUnavailable, probeError);
        }

        return string.IsNullOrWhiteSpace(runtimeVersion)
            ? Failed(WebShellFailureKind.RuntimeUnavailable, "WebView2 Runtime version not found.")
            : Available;
    }

    private static WebShellFailure CreateFailure(WebShellFailureKind kind, string? technicalDetail)
    {
        var message = kind switch
        {
            WebShellFailureKind.RuntimeUnavailable =>
                "未检测到 Microsoft Edge WebView2 运行时，无法在客户端内显示 Mikan Hub。请安装 WebView2 运行时，或选择用系统浏览器打开。",
            WebShellFailureKind.CoreWebView2InitFailed =>
                "内嵌浏览器初始化失败，无法在客户端内显示 Mikan Hub。你可以重试，或选择用系统浏览器打开。",
            WebShellFailureKind.UserDataFolderNotWritable =>
                "内嵌浏览器的数据目录无法写入，无法在客户端内显示 Mikan Hub。请检查目录权限，或选择用系统浏览器打开。",
            WebShellFailureKind.NavigationFailed =>
                "页面加载失败，请检查网络或服务器地址后重试，或选择用系统浏览器打开。",
            _ => throw new ArgumentOutOfRangeException(nameof(kind), kind, null),
        };

        return new WebShellFailure(
            kind,
            message,
            string.IsNullOrWhiteSpace(technicalDetail) ? kind.ToString() : technicalDetail,
            kind == WebShellFailureKind.NavigationFailed
                ? new[] { WebShellFallbackAction.Retry, WebShellFallbackAction.OpenInSystemBrowser }
                : new[] { WebShellFallbackAction.OpenInSystemBrowser });
    }
}
