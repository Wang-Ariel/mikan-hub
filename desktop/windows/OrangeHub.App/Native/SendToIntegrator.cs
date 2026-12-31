using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using OrangeHub.Core.Config;

namespace OrangeHub.App.Native;

/// <summary>
/// Manages zero-admin user-level File Explorer integration for "小橘传书":
/// 1) shell:sendto shortcut ("小橘传书.lnk")
/// 2) optional HKCU right-click context menu ("通过小橘传书发送") on files and folders
///    (folders are packed into "&lt;folder&gt;.zip" when sent)
/// </summary>
public static class SendToIntegrator
{
    public const string ShortcutDisplayName = "小橘传书";
    private const string ContextMenuKeyPath = @"Software\Classes\*\shell\OrangeHubDrop";
    private const string DirectoryContextMenuKeyPath = @"Software\Classes\Directory\shell\OrangeHubDrop";

    public static string GetSendToShortcutPath()
    {
        var sendToDir = Environment.GetFolderPath(Environment.SpecialFolder.SendTo);
        return Path.Combine(sendToDir, ShortcutDisplayName + ".lnk");
    }

    public static bool IsSendToRegistered() => File.Exists(GetSendToShortcutPath());

    public static bool IsContextMenuRegistered()
    {
        using var key = Registry.CurrentUser.OpenSubKey(ContextMenuKeyPath, writable: false);
        return key is not null;
    }

    public static void RegisterSendTo(string? executablePath = null)
    {
        var exePath = ResolveExecutablePath(executablePath);
        var shortcutPath = GetSendToShortcutPath();
        Directory.CreateDirectory(Path.GetDirectoryName(shortcutPath)!);

        var shellType = Type.GetTypeFromProgID("WScript.Shell")
            ?? throw new InvalidOperationException("无法初始化 Windows Script Host 组件以创建快捷方式");

        dynamic? shell = null;
        dynamic? shortcut = null;
        try
        {
            shell = Activator.CreateInstance(shellType);
            shortcut = shell!.CreateShortcut(shortcutPath);
            shortcut.TargetPath = exePath;
            shortcut.Arguments = "--send";
            shortcut.WorkingDirectory = Path.GetDirectoryName(exePath) ?? string.Empty;
            shortcut.Description = "使用 Mikan Hub 小橘传书发送选中的文件或文件夹（文件夹自动打包 .zip）";
            shortcut.IconLocation = $"{exePath},0";
            shortcut.Save();
        }
        finally
        {
            if (shortcut is not null) Marshal.FinalReleaseComObject(shortcut);
            if (shell is not null) Marshal.FinalReleaseComObject(shell);
        }
    }

    public static void UnregisterSendTo()
    {
        var shortcutPath = GetSendToShortcutPath();
        if (File.Exists(shortcutPath))
        {
            File.Delete(shortcutPath);
        }
    }

    public static void RegisterContextMenu(string? executablePath = null)
    {
        var exePath = ResolveExecutablePath(executablePath);
        foreach (var keyPath in new[] { ContextMenuKeyPath, DirectoryContextMenuKeyPath })
        {
            using var root = Registry.CurrentUser.CreateSubKey(keyPath);
            root.SetValue(string.Empty, "通过小橘传书发送");
            root.SetValue("Icon", exePath);

            using var command = root.CreateSubKey("command");
            command.SetValue(string.Empty, $"\"{exePath}\" --send \"%1\"");
        }
    }

    public static void UnregisterContextMenu()
    {
        Registry.CurrentUser.DeleteSubKeyTree(ContextMenuKeyPath, throwOnMissingSubKey: false);
        Registry.CurrentUser.DeleteSubKeyTree(DirectoryContextMenuKeyPath, throwOnMissingSubKey: false);
    }

    /// <summary>
    /// Re-points an existing SendTo shortcut / context-menu entry at the running executable when it still
    /// targets the pre-rename OrangeHub.exe or an executable that no longer exists. Only entries the user
    /// already enabled are touched; another still-present install keeps its registration. Returns user-facing messages for any entry that could not be updated.
    /// </summary>
    public static IReadOnlyList<string> RefreshStaleRegistrations(string? executablePath = null)
    {
        var failures = new List<string>();
        string exePath;
        try
        {
            exePath = ResolveExecutablePath(executablePath);
        }
        catch (Exception ex)
        {
            failures.Add($"无法检查右键集成：{ex.Message}");
            return failures;
        }

        try
        {
            if (IsSendToRegistered() && ShellPaths.ShouldMigrate(ReadShortcutTarget(GetSendToShortcutPath()), exePath))
            {
                RegisterSendTo(exePath);
            }
        }
        catch (Exception ex)
        {
            failures.Add($"「发送到 → 小橘传书」仍指向旧版程序，请在托盘菜单里重新注册：{ex.Message}");
        }

        try
        {
            string? command;
            using (var key = Registry.CurrentUser.OpenSubKey(ContextMenuKeyPath + @"\command", writable: false))
            {
                command = key?.GetValue(string.Empty) as string;
            }
            bool hasDirectoryEntry;
            using (var dirKey = Registry.CurrentUser.OpenSubKey(DirectoryContextMenuKeyPath + @"\command", writable: false))
            {
                hasDirectoryEntry = dirKey?.GetValue(string.Empty) is string;
            }
            // 旧版本只注册了文件右键：已开启右键菜单的用户自动补上文件夹右键（文件夹发送时自动打包 .zip）
            if (command is not null && (!hasDirectoryEntry || ShellPaths.ShouldMigrate(ShellPaths.ExtractExecutablePath(command), exePath)))
            {
                RegisterContextMenu(exePath);
            }
        }
        catch (Exception ex)
        {
            failures.Add($"右键菜单「通过小橘传书发送」仍指向旧版程序，请在托盘菜单里重新注册：{ex.Message}");
        }

        return failures;
    }

    private static string? ReadShortcutTarget(string shortcutPath)
    {
        var shellType = Type.GetTypeFromProgID("WScript.Shell")
            ?? throw new InvalidOperationException("无法初始化 Windows Script Host 组件以读取快捷方式");
        dynamic? shell = null;
        dynamic? shortcut = null;
        try
        {
            shell = Activator.CreateInstance(shellType);
            shortcut = shell!.CreateShortcut(shortcutPath);
            return (string?)shortcut.TargetPath;
        }
        finally
        {
            if (shortcut is not null) Marshal.FinalReleaseComObject(shortcut);
            if (shell is not null) Marshal.FinalReleaseComObject(shell);
        }
    }

    private static string ResolveExecutablePath(string? overridePath)
    {
        var path = string.IsNullOrWhiteSpace(overridePath) ? Environment.ProcessPath : overridePath;
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
        {
            throw new InvalidOperationException("无法定位 Mikan Hub 可执行文件路径");
        }
        return path;
    }
}
