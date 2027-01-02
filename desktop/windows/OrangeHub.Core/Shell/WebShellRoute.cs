namespace OrangeHub.Core.Shell;

/// <summary>
/// Builds the URL the main shell opens for a relative route. Only site-relative routes ("/", "/drop",
/// "/?tab=photos") are accepted; absolute URLs, protocol-relative "//host", backslashes and control
/// characters are rejected so a route can never move the shell to another origin.
/// </summary>
public static class WebShellRoute
{
    public static bool TryNormalize(string? relativeRoute, out string normalized)
    {
        normalized = "/";
        var route = (relativeRoute ?? string.Empty).Trim();
        if (route.Length == 0)
        {
            return true;
        }

        if (route.Any(c => char.IsControl(c) || c == '\\'))
        {
            return false;
        }

        if (route[0] == '?' || route[0] == '#')
        {
            route = "/" + route;
        }

        if (route[0] != '/' || route.StartsWith("//", StringComparison.Ordinal))
        {
            return false;
        }

        normalized = route;
        return true;
    }

    /// <summary>Resolves <paramref name="relativeRoute"/> against the server URL; throws for unsafe routes.</summary>
    public static Uri Resolve(Uri serverUrl, string? relativeRoute)
    {
        ArgumentNullException.ThrowIfNull(serverUrl);
        if (!TryNormalize(relativeRoute, out var route))
        {
            throw new ArgumentException("主界面页面地址无效：只能是以 / 开头的站内路径。", nameof(relativeRoute));
        }

        var origin = new Uri(serverUrl.GetLeftPart(UriPartial.Authority) + "/");
        var target = new Uri(origin, route);
        if (!WebShellNavigationPolicy.OriginEquals(origin, target))
        {
            throw new ArgumentException("主界面页面地址无效：不能跳转到其他站点。", nameof(relativeRoute));
        }

        return target;
    }
}
