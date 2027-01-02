namespace OrangeHub.Core.Shell;

/// <summary>Why the main window is being closed (mirrors the WinForms CloseReason values that matter).</summary>
public enum MainWindowCloseTrigger
{
    /// <summary>The user clicked the close button, pressed Alt+F4, or code called Close().</summary>
    UserClosing,
    ApplicationExit,
    WindowsShutDown,
    TaskManagerClosing,
    Other,
}

public enum MainWindowCloseAction
{
    /// <summary>Cancel the close and hide the window; the app keeps running in the tray.</summary>
    HideToTray,

    /// <summary>Really close the window and release WebView2.</summary>
    Close,
}

/// <summary>Closing the main window only hides it; only the tray's 退出 (or Windows/Task Manager) really closes it.</summary>
public static class MainWindowClosePolicy
{
    public static MainWindowCloseAction Decide(MainWindowCloseTrigger trigger, bool exitRequested) =>
        trigger == MainWindowCloseTrigger.UserClosing && !exitRequested
            ? MainWindowCloseAction.HideToTray
            : MainWindowCloseAction.Close;
}

public enum WebShellTheme
{
    Light,
    Dark,
}

/// <summary>Theme requested for the main window; System follows the Windows app theme.</summary>
public enum WebShellThemePreference
{
    System,
    Light,
    Dark,
}

public static class WebShellThemePolicy
{
    /// <summary>
    /// Resolves the effective theme. <paramref name="appsUseLightTheme"/> is the Windows
    /// HKCU\...\Themes\Personalize AppsUseLightTheme value (0 = dark); a missing value means light.
    /// </summary>
    public static WebShellTheme Resolve(WebShellThemePreference preference, int? appsUseLightTheme) => preference switch
    {
        WebShellThemePreference.Dark => WebShellTheme.Dark,
        WebShellThemePreference.Light => WebShellTheme.Light,
        _ => appsUseLightTheme == 0 ? WebShellTheme.Dark : WebShellTheme.Light,
    };
}
