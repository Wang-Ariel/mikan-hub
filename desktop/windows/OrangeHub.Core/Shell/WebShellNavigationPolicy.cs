namespace OrangeHub.Core.Shell;

/// <summary>What the main shell window should do with a navigation or new-window request.</summary>
public enum WebShellNavigationAction
{
    /// <summary>Open inside the main shell window.</summary>
    AllowInShell,

    /// <summary>Hand the URL to the system default browser.</summary>
    OpenInSystemBrowser,

    /// <summary>Block the navigation entirely.</summary>
    Block,

    /// <summary>The Hub's 小橘传书 page: open the native send window instead of loading the page.</summary>
    OpenNativeDrop,
}

/// <summary>
/// Pure navigation policy for the WebView2 main shell: only http(s) URLs that are exactly same-origin
/// with the configured server (scheme, host as the browser serializes it, effective port) stay in the shell;
/// other http(s) URLs go to the system browser; everything else (javascript:, file:, data:, blob:, unknown
/// schemes) is blocked. about:blank is allowed only as the initial page.
/// The server's /drop page is never loaded in the shell: as a web page it would register the PC as another
/// device and offer this PC as a send target, so the shell opens the native 小橘传书 window instead.
/// </summary>
public sealed class WebShellNavigationPolicy
{
    private readonly Uri _server;

    public WebShellNavigationPolicy(Uri serverUrl)
    {
        ArgumentNullException.ThrowIfNull(serverUrl);
        if (!serverUrl.IsAbsoluteUri || !IsHttp(serverUrl))
        {
            throw new ArgumentException("Server URL must be an absolute http(s) URL.", nameof(serverUrl));
        }

        _server = serverUrl;
    }

    public WebShellNavigationAction Evaluate(string? url, bool isInitialNavigation = false)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return WebShellNavigationAction.Block;
        }

        var trimmed = url.Trim();
        if (string.Equals(trimmed, "about:blank", StringComparison.OrdinalIgnoreCase))
        {
            return isInitialNavigation ? WebShellNavigationAction.AllowInShell : WebShellNavigationAction.Block;
        }

        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
        {
            return WebShellNavigationAction.Block;
        }

        if (!IsHttp(uri))
        {
            // javascript:, file:, data:, blob:, ms-settings:, etc. never leave or enter the shell.
            return WebShellNavigationAction.Block;
        }

        if (uri.Host.Length == 0)
        {
            return WebShellNavigationAction.Block;
        }

        if (!IsSameOrigin(uri) || uri.UserInfo.Length != 0)
        {
            return WebShellNavigationAction.OpenInSystemBrowser;
        }

        return IsNativeDropPath(uri) ? WebShellNavigationAction.OpenNativeDrop : WebShellNavigationAction.AllowInShell;
    }

    /// <summary>New-window requests follow the same policy (never initial navigation).</summary>
    public WebShellNavigationAction EvaluateNewWindow(string? url) => Evaluate(url, isInitialNavigation: false);

    /// <summary>
    /// Sub-frame navigations: about:blank and about:srcdoc frames stay (pages build frames from them); a
    /// cross-origin frame never loads in the shell and only a user click on it hands the URL to the system
    /// browser, so a background iframe can never open browser windows on its own. A /drop frame never loads.
    /// </summary>
    public WebShellNavigationAction EvaluateFrame(string? url, bool isUserInitiated)
    {
        var trimmed = url?.Trim();
        if (string.Equals(trimmed, "about:blank", StringComparison.OrdinalIgnoreCase)
            || string.Equals(trimmed, "about:srcdoc", StringComparison.OrdinalIgnoreCase))
        {
            return WebShellNavigationAction.AllowInShell;
        }

        var action = Evaluate(trimmed);
        return action switch
        {
            WebShellNavigationAction.OpenInSystemBrowser when !isUserInitiated => WebShellNavigationAction.Block,
            WebShellNavigationAction.OpenNativeDrop => WebShellNavigationAction.Block,
            _ => action,
        };
    }

    /// <summary>
    /// A request to the server's host on another origin (other port or scheme). Cookies are not isolated
    /// by port, so such subresource requests would carry the session cookie; the shell refuses them.
    /// </summary>
    public bool IsSameHostOtherOrigin(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri)
        && IsHttp(uri)
        && string.Equals(NormalizeHost(uri), NormalizeHost(_server), StringComparison.Ordinal)
        && !IsSameOrigin(uri);

    public bool IsSameOrigin(Uri uri) => OriginEquals(_server, uri);

    /// <summary>family-hub serves the 小橘传书 page at /drop and /drop/ (Express routes are case-insensitive).</summary>
    public static bool IsNativeDropPath(Uri uri) =>
        string.Equals(uri.AbsolutePath, "/drop", StringComparison.OrdinalIgnoreCase)
        || string.Equals(uri.AbsolutePath, "/drop/", StringComparison.OrdinalIgnoreCase);

    internal static bool OriginEquals(Uri a, Uri b) =>
        string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase)
        && string.Equals(NormalizeHost(a), NormalizeHost(b), StringComparison.Ordinal)
        && a.Port == b.Port;

    /// <summary>
    /// The host as a browser origin serializes it: punycode, lower case. A trailing dot is kept because
    /// "host." and "host" are different origins to the browser.
    /// </summary>
    internal static string NormalizeHost(Uri uri) => uri.IdnHost.ToLowerInvariant();

    private static bool IsHttp(Uri uri) =>
        uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps;
}
