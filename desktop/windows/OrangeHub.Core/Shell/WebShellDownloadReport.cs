namespace OrangeHub.Core.Shell;

/// <summary>What the main window tells the user when a WebView2 download ends.</summary>
public sealed record WebShellDownloadNotice(bool NotifyUser, bool OfferOpenFolder, string Message);

/// <summary>
/// Download decisions for the main window: the target folder and the user-facing outcome. Interrupt reasons
/// are WebView2's CoreWebView2DownloadInterruptReason names; only a cancel by the user stays silent.
/// </summary>
public static class WebShellDownloadReport
{
    /// <summary>The configured receive folder (same as 小橘传书), or the user's Downloads folder.</summary>
    public static string ChooseFolder(string? configuredDownloadDirectory) =>
        string.IsNullOrWhiteSpace(configuredDownloadDirectory)
            ? WebShellDownloadPathPolicy.DefaultDownloadsFolder()
            : configuredDownloadDirectory;

    public static WebShellDownloadNotice Completed(string filePath)
    {
        var name = Path.GetFileName(filePath);
        var folder = Path.GetDirectoryName(filePath) ?? string.Empty;
        return new WebShellDownloadNotice(true, true, $"「{name}」已下载到：\n{folder}\n\n是否打开所在文件夹？");
    }

    public static WebShellDownloadNotice Interrupted(string? fileName, string? interruptReason)
    {
        var name = string.IsNullOrWhiteSpace(fileName) ? "文件" : $"「{fileName}」";
        var reason = interruptReason ?? string.Empty;
        if (reason is "UserCanceled")
        {
            return new WebShellDownloadNotice(false, false, $"{name}的下载已取消。");
        }

        var why = reason switch
        {
            "FileNoSpace" => "磁盘空间不足",
            "FileAccessDenied" => "没有写入下载文件夹的权限",
            "FileNameTooLong" => "文件名或路径过长",
            "FileTooLarge" => "文件过大",
            "FileBlockedByPolicy" or "FileMalicious" or "FileSecurityCheckFailed" => "被系统安全策略拦截",
            "NetworkFailed" or "NetworkTimeout" or "NetworkDisconnected" or "NetworkServerDown" => "网络连接中断",
            "ServerUnauthorized" or "ServerForbidden" => "服务器拒绝访问（登录可能已失效）",
            "UserShutdown" => "程序已退出",
            "" => "未知原因",
            _ => reason,
        };
        return new WebShellDownloadNotice(true, false, $"{name}下载失败：{why}。请重试。");
    }
}
