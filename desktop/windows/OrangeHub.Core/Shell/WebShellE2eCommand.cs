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
}

/// <summary>
/// A parsed, validated E2E hook command: `--e2e &lt;action&gt; [args]`. Results are written only as
/// <see cref="OutputName"/> inside the data directory's e2e folder, never to an arbitrary path.
/// </summary>
public sealed partial record WebShellE2eCommand(WebShellE2eAction Action, string? OutputName, string? Argument)
{
    public const string HooksVariable = "MIKANHUB_TEST_E2E_HOOKS";

    public static bool TryParse(IReadOnlyList<string> args, out WebShellE2eCommand? command)
    {
        command = null;
        if (args is null || args.Count == 0)
        {
            return false;
        }

        string? Arg(int i) => i < args.Count ? args[i] : null;
        var action = args[0];
        switch (action)
        {
            case "tray-click" when !string.IsNullOrWhiteSpace(Arg(1)) && args.Count == 2:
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
            case "capture-web" when args.Count == 2 && IsSafeOutputName(args[1]) && args[1].EndsWith(".png", StringComparison.OrdinalIgnoreCase):
                command = new(WebShellE2eAction.CaptureWeb, args[1], null);
                return true;
            default:
                return false;
        }
    }

    /// <summary>A plain file name (letters, digits, '.', '_', '-'), never a path.</summary>
    public static bool IsSafeOutputName(string? name) =>
        !string.IsNullOrEmpty(name) && OutputNamePattern().IsMatch(name) && name.Trim('.').Length > 0;

    [GeneratedRegex("^[A-Za-z0-9_.-]{1,64}$")]
    private static partial Regex OutputNamePattern();
}
