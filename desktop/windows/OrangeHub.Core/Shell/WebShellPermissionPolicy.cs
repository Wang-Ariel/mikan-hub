namespace OrangeHub.Core.Shell;

public enum WebShellPermissionDecision
{
    /// <summary>Let WebView2 ask the user with its own prompt.</summary>
    Default,
    Allow,
    Deny,
}

/// <summary>
/// WebView2 permission requests in the main window. Requests from anything but the server origin are denied.
/// The Hub starts some downloads from script (zip exports, several files in a row); Chromium would hold the
/// second one behind a "multiple automatic downloads" prompt, so that one is allowed for the server origin.
/// Everything else (camera, microphone, notifications, ...) keeps WebView2's normal prompt.
/// Permission kinds are CoreWebView2PermissionKind names.
/// </summary>
public static class WebShellPermissionPolicy
{
    public static WebShellPermissionDecision Decide(WebShellNavigationPolicy navigationPolicy, string permissionKind, string? requestingUri)
    {
        ArgumentNullException.ThrowIfNull(navigationPolicy);
        if (navigationPolicy.Evaluate(requestingUri) != WebShellNavigationAction.AllowInShell)
        {
            return WebShellPermissionDecision.Deny;
        }

        return permissionKind == "MultipleAutomaticDownloads"
            ? WebShellPermissionDecision.Allow
            : WebShellPermissionDecision.Default;
    }
}
