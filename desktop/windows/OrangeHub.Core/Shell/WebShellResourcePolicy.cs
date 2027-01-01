using System.Net;

namespace OrangeHub.Core.Shell;

public enum WebShellResourceDecision
{
    /// <summary>Let the request go to the network.</summary>
    Allow,

    /// <summary>Answer 403 from the shell: the server host on another origin would receive the session cookie.</summary>
    Forbid,

    /// <summary>Answer 204 from the shell: the 小橘传书 page (/drop) never loads in the main window.</summary>
    NoContent,
}

/// <summary>
/// What the main window does with a request it intercepts (WebView2 WebResourceRequested). The decision
/// depends only on the URL, not on the resource context or on who made the request: the main document,
/// an iframe, a dedicated, shared or service worker all get the same answer.
/// </summary>
public static class WebShellResourcePolicy
{
    /// <summary>
    /// The WebView2 filter (glob over the whole URL) that catches every request to the server host, whatever
    /// the scheme or port. It also matches other URLs containing that text; <see cref="Decide"/> checks exactly.
    /// An IPv6 host is written the way URLs carry it: in brackets, compressed.
    /// </summary>
    public static string HostFilter(Uri origin)
    {
        ArgumentNullException.ThrowIfNull(origin);
        var host = origin.HostNameType == UriHostNameType.IPv6 && IPAddress.TryParse(origin.DnsSafeHost, out var address)
            ? "[" + new IPAddress(address.GetAddressBytes()).ToString() + "]"
            : origin.IdnHost;
        return $"*://{host.ToLowerInvariant()}*";
    }

    public static WebShellResourceDecision Decide(WebShellNavigationPolicy policy, string? requestUri)
    {
        ArgumentNullException.ThrowIfNull(policy);
        if (policy.IsSameHostOtherOrigin(requestUri))
        {
            return WebShellResourceDecision.Forbid;
        }

        return Uri.TryCreate(requestUri, UriKind.Absolute, out var uri)
            && policy.IsSameOrigin(uri)
            && WebShellNavigationPolicy.IsNativeDropPath(uri)
                ? WebShellResourceDecision.NoContent
                : WebShellResourceDecision.Allow;
    }
}
