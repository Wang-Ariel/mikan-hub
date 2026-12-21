using OrangeHub.Core.Config;

namespace OrangeHub.Core.Drop;

public enum DropConnectionState
{
    Unauthenticated,
    Connecting,
    Connected,
    Reconnecting,
    DeviceRemoved
}

public sealed record DropUser(string Id, string DisplayName);

public sealed record DropDevice(
    string Id,
    string Name,
    string Platform,
    bool Online,
    bool IsThis,
    long LastSeenAt,
    string? UserId = null,
    string? UserName = null
);

public sealed record FamilyMember(
    string UserId,
    string DisplayName,
    bool HasOnlineDevice = false
);

public sealed record DropDeviceList(
    DropUser? Me,
    string? ThisDeviceId,
    IReadOnlyList<DropDevice> MyDevices,
    IReadOnlyList<DropDevice> FamilyDevices,
    IReadOnlyList<FamilyMember> FamilyMembers
);

public sealed record DropTarget(
    DropTargetKind Kind,
    string? DeviceId,
    string? UserId,
    string DisplayName
)
{
    public static DropTarget ForDevice(DropDevice device)
    {
        ArgumentNullException.ThrowIfNull(device);
        var label = string.IsNullOrWhiteSpace(device.UserName)
            ? device.Name
            : $"{device.UserName} · {device.Name}";
        return new DropTarget(DropTargetKind.Device, device.Id, device.UserId, label);
    }

    public static DropTarget ForFamilyMember(FamilyMember member)
    {
        ArgumentNullException.ThrowIfNull(member);
        return new DropTarget(DropTargetKind.FamilyMember, null, member.UserId, member.DisplayName);
    }

    public SavedDropTarget ToSaved() => new(Kind, DeviceId, UserId, DisplayName);
}

public sealed record DropItem(
    string Id,
    string Kind,
    string? Text,
    string? Filename,
    string? MimeType,
    long Size,
    string? FromUserId,
    string? FromUserName,
    string? FromDeviceId,
    string? FromDeviceName,
    string? ToUserId,
    string? ToUserName,
    string? ToDeviceId,
    string? ToDeviceName,
    bool Outgoing,
    bool Incoming,
    bool ToThisDevice,
    long CreatedAt,
    long ExpiresAt
)
{
    public bool IsText => string.Equals(Kind, "text", StringComparison.OrdinalIgnoreCase);
    public bool IsImage => string.Equals(Kind, "image", StringComparison.OrdinalIgnoreCase);
    public bool IsFile => !IsText;
}

public sealed record IncomingDropNotification(
    DropItem Item,
    string? LocalFilePath = null,
    string? DownloadError = null
);
