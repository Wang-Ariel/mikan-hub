using System.Text.Json;
using System.Text.RegularExpressions;

namespace OrangeHub.Core.Shell;

/// <summary>
/// The Hub's 小橘传书 page (/drop) identifies the current device by a random id it keeps in localStorage.
/// Inside the main window that would register the PC a second time (as "Windows 电脑") and offer this
/// desktop client as a send target. The main window therefore seeds the page's device id with the tray
/// client's device id, on the server origin only, before any page script runs.
/// </summary>
public static partial class WebShellDeviceIdentity
{
    /// <summary>localStorage key used by family-hub/public/drop.js.</summary>
    public const string DropDeviceIdStorageKey = "orangeDrop.deviceId";

    /// <summary>Returns the document-created script, or null when the device id is not one the server accepts.</summary>
    public static string? BuildDocumentScript(Uri serverUrl, string? deviceId)
    {
        ArgumentNullException.ThrowIfNull(serverUrl);
        if (string.IsNullOrEmpty(deviceId) || !DeviceIdPattern().IsMatch(deviceId))
        {
            return null;
        }

        var origin = WebOrigin(serverUrl);
        return "(function(){try{if(location.origin!==" + JsonSerializer.Serialize(origin) + ")return;"
            + "var k=" + JsonSerializer.Serialize(DropDeviceIdStorageKey) + ",v=" + JsonSerializer.Serialize(deviceId) + ";"
            + "if(localStorage.getItem(k)!==v)localStorage.setItem(k,v);}catch(e){}})();";
    }

    /// <summary>The origin string as window.location.origin reports it (default port omitted, punycode host).</summary>
    public static string WebOrigin(Uri serverUrl)
    {
        ArgumentNullException.ThrowIfNull(serverUrl);
        var host = WebShellNavigationPolicy.NormalizeHost(serverUrl);
        return serverUrl.IsDefaultPort
            ? $"{serverUrl.Scheme}://{host}"
            : $"{serverUrl.Scheme}://{host}:{serverUrl.Port}";
    }

    // Same rule as the server's DEVICE_ID_RE (family-hub/drop-relay.js) and drop.js.
    [GeneratedRegex("^[A-Za-z0-9_-]{16,64}$")]
    private static partial Regex DeviceIdPattern();
}
