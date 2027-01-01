using System.Text.RegularExpressions;

namespace OrangeHub.Core.Shell;

/// <summary>E2E hook actions a second instance may forward (only with MIKANHUB_TEST_E2E_HOOKS=1).</summary>
public enum WebShellE2eAction
{
    /// <summary>Click a tray menu item by its exact text (same handler as a real click).</summary>
    TrayClick,

    /// <summary>Run the tray icon double-click handler.</summary>
    TrayDoubleClick,

    /// <summary>Show the tray context menu (for a screenshot).</summary>
    TrayMenuShow,

    /// <summary>Close the tray context menu.</summary>
    TrayMenuHide,

    /// <summary>Write window, tray and session state as JSON.</summary>
    State,

    /// <summary>Run a script in the main window page and write its JSON result.</summary>
    Eval,

    /// <summary>Write the page pixels (CoreWebView2.CapturePreviewAsync) as PNG.</summary>
    CaptureWeb,

    /// <summary>A trusted mouse click at page CSS coordinates (DevTools Input.dispatchMouseEvent).</summary>
    Click,

    /// <summary>Click the open login window's authorize button (same handler as a real click).</summary>
    LoginClick,

    /// <summary>Click a target card of the open 小橘传书 window by its title (same handler as a real click).</summary>
    PickerClick,
}

/// <summary>
/// A parsed, validated E2E hook command: `--e2e &lt;action&gt; [args]`. Results are written only as
/// <see cref="OutputName"/> inside the data directory's e2e folder, never to an arbitrary path.
/// </summary>
public sealed partial record WebShellE2eCommand(WebShellE2eAction Action, string? OutputName, string? Argument)
{
    public const string HooksVariable = "MIKANHUB_TEST_E2E_HOOKS";

    /// <summary>
    /// The only tray menu items a hook may click. System-integration toggles (Send To, context menu) and the
    /// server/sign-in window are deliberately not reachable from the test entry point.
    /// </summary>
    public static readonly IReadOnlyCollection<string> AllowedTrayItems = new[]
    {
        "打开 Mikan Hub",
        "小橘传书：发送剪贴板 (Ctrl+Alt+V)",
        "退出登录（清除本地凭据）",
        "退出 Mikan Hub",
    };

    public static bool TryParse(IReadOnlyList<string> args, out WebShellE2eCommand? command)
    {
        command = null;
        if (args is null || args.Count == 0)
        {
            return false;
        }

        var action = args[0];
        switch (action)
        {
            case "tray-click" when args.Count == 2 && AllowedTrayItems.Contains(args[1], StringComparer.Ordinal):
                command = new(WebShellE2eAction.TrayClick, null, args[1]);
                return true;
            case "tray-doubleclick" when args.Count == 1:
                command = new(WebShellE2eAction.TrayDoubleClick, null, null);
                return true;
            case "tray-menu-show" when args.Count == 1:
                command = new(WebShellE2eAction.TrayMenuShow, null, null);
                return true;
            case "tray-menu-hide" when args.Count == 1:
                command = new(WebShellE2eAction.TrayMenuHide, null, null);
                return true;
            case "state" when args.Count == 2 && IsSafeOutputName(args[1]):
                command = new(WebShellE2eAction.State, args[1], null);
                return true;
            case "eval" when args.Count == 3 && IsSafeOutputName(args[1]) && !string.IsNullOrWhiteSpace(args[2]):
                command = new(WebShellE2eAction.Eval, args[1], args[2]);
                return true;
            case "click" when args.Count == 3 && TryCoordinate(args[1]) && TryCoordinate(args[2]):
                command = new(WebShellE2eAction.Click, null, $"{args[1]},{args[2]}");
                return true;
            case "login-click" when args.Count == 1:
                command = new(WebShellE2eAction.LoginClick, null, null);
                return true;
            case "picker-click" when args.Count == 2 && !string.IsNullOrWhiteSpace(args[1]) && args[1].Length <= 100:
                command = new(WebShellE2eAction.PickerClick, null, args[1]);
                return true;
            case "capture-web" when args.Count == 2 && IsSafeOutputName(args[1]) && args[1].EndsWith(".png", StringComparison.OrdinalIgnoreCase):
                command = new(WebShellE2eAction.CaptureWeb, args[1], null);
                return true;
            default:
                return false;
        }
    }

    private static bool TryCoordinate(string value) =>
        double.TryParse(value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v)
        && v is >= 0 and <= 10_000;

    /// <summary>A plain file name (letters, digits, '.', '_', '-'), never a path.</summary>
    public static bool IsSafeOutputName(string? name) =>
        !string.IsNullOrEmpty(name) && OutputNamePattern().IsMatch(name) && name.Trim('.').Length > 0;

    [GeneratedRegex("^[A-Za-z0-9_.-]{1,64}$")]
    private static partial Regex OutputNamePattern();
}
