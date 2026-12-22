using System.Security.Cryptography;
using System.Text.Json.Serialization;

namespace OrangeHub.Core.Config;

public enum DropTargetKind
{
    Device = 0,
    FamilyMember = 1
}

public sealed record SavedDropTarget(
    [property: JsonPropertyName("kind")] DropTargetKind Kind,
    [property: JsonPropertyName("deviceId")] string? DeviceId,
    [property: JsonPropertyName("userId")] string? UserId,
    [property: JsonPropertyName("displayName")] string DisplayName,
    [property: JsonPropertyName("isOwnDevice")] bool? IsOwnDevice = null
);

public sealed class AppConfig
{
    [JsonPropertyName("serverUrl")]
    public string ServerUrl { get; set; } = string.Empty;

    [JsonPropertyName("deviceId")]
    public string DeviceId { get; set; } = string.Empty;

    [JsonPropertyName("deviceName")]
    public string DeviceName { get; set; } = string.Empty;

    [JsonPropertyName("downloadDirectory")]
    public string DownloadDirectory { get; set; } = string.Empty;

    [JsonPropertyName("lastTarget")]
    public SavedDropTarget? LastTarget { get; set; }

    [JsonPropertyName("hotkeyModifiers")]
    public uint HotkeyModifiers { get; set; } = 0x0001 | 0x0002; // MOD_ALT | MOD_CONTROL

    [JsonPropertyName("hotkeyVirtualKey")]
    public uint HotkeyVirtualKey { get; set; } = 0x56; // 'V' -> Ctrl+Alt+V

    [JsonPropertyName("autoDownloadFiles")]
    public bool AutoDownloadFiles { get; set; } = true;

    public static string GenerateDeviceId()
    {
        Span<byte> bytes = stackalloc byte[16];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    public static string ResolveDefaultDownloadDirectory()
    {
        var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (string.IsNullOrWhiteSpace(userProfile))
        {
            userProfile = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        }
        return Path.Combine(userProfile, "Downloads", "OrangeHub");
    }

    public static string ResolveDefaultDeviceName()
    {
        var machine = (Environment.MachineName ?? string.Empty).Trim();
        return string.IsNullOrWhiteSpace(machine) ? "Windows 电脑" : machine;
    }

    public static string NormalizeServerUrl(string rawUrl)
    {
        var trimmed = (rawUrl ?? string.Empty).Trim();
        if (string.IsNullOrEmpty(trimmed))
        {
            throw new ArgumentException("请输入 Orange Hub 服务器地址", nameof(rawUrl));
        }

        if (!trimmed.Contains("://", StringComparison.Ordinal))
        {
            trimmed = "https://" + trimmed;
        }

        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
            string.IsNullOrWhiteSpace(uri.Host))
        {
            throw new ArgumentException("服务器地址格式无效，请输入有效的 http(s) 地址", nameof(rawUrl));
        }

        var builder = new UriBuilder(uri)
        {
            Query = string.Empty,
            Fragment = string.Empty
        };
        var normalized = builder.Uri.ToString().TrimEnd('/');
        return normalized;
    }

    public void EnsureDefaults()
    {
        if (string.IsNullOrWhiteSpace(DeviceId) || DeviceId.Length < 16 || DeviceId.Length > 64)
        {
            DeviceId = GenerateDeviceId();
        }
        if (string.IsNullOrWhiteSpace(DeviceName))
        {
            DeviceName = ResolveDefaultDeviceName();
        }
        if (string.IsNullOrWhiteSpace(DownloadDirectory))
        {
            DownloadDirectory = ResolveDefaultDownloadDirectory();
        }
    }
}
