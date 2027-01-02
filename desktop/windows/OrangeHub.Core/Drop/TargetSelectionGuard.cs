using OrangeHub.Core.Config;

namespace OrangeHub.Core.Drop;

public sealed record TargetResolutionResult(
    DropTarget? SelectedTarget,
    bool PreviousTargetMissing,
    string? WarningMessage
);

/// <summary>
/// Resolves a remembered target against the latest device/member directory using composite
/// (ownership/userId, deviceId) identity. Strictly refuses to silently redirect when a
/// previously chosen device disappears or when another user happens to share the same deviceId.
/// </summary>
public static class TargetSelectionGuard
{
    public static TargetResolutionResult Resolve(SavedDropTarget? remembered, DropDeviceList directory)
    {
        ArgumentNullException.ThrowIfNull(directory);

        if (remembered is null)
        {
            return new TargetResolutionResult(null, PreviousTargetMissing: false, WarningMessage: null);
        }

        if (remembered.Kind == DropTargetKind.Device && !string.IsNullOrWhiteSpace(remembered.DeviceId))
        {
            var meId = directory.Me?.Id;

            if (remembered.IsOwnDevice == true)
            {
                var myMatch = directory.MyDevices.FirstOrDefault(d =>
                    !d.IsThis &&
                    string.Equals(d.Id, remembered.DeviceId, StringComparison.Ordinal) &&
                    OwnUserMatches(remembered.UserId, d.UserId ?? meId));

                if (myMatch is not null)
                {
                    return new TargetResolutionResult(
                        DropTarget.ForOwnDevice(myMatch, meId),
                        PreviousTargetMissing: false,
                        WarningMessage: null);
                }

                return MissingDeviceResult(remembered.DisplayName);
            }

            if (remembered.IsOwnDevice == false)
            {
                if (!string.IsNullOrWhiteSpace(remembered.UserId))
                {
                    var familyMatch = directory.FamilyDevices.FirstOrDefault(d =>
                        string.Equals(d.Id, remembered.DeviceId, StringComparison.Ordinal) &&
                        string.Equals(d.UserId, remembered.UserId, StringComparison.Ordinal));

                    if (familyMatch is not null)
                    {
                        return new TargetResolutionResult(
                            DropTarget.ForFamilyDevice(familyMatch),
                            PreviousTargetMissing: false,
                            WarningMessage: null);
                    }
                }

                return MissingDeviceResult(remembered.DisplayName);
            }

            // Legacy saved target without explicit IsOwnDevice flag: require strict UserId match
            if (!string.IsNullOrWhiteSpace(remembered.UserId))
            {
                var myMatch = directory.MyDevices.FirstOrDefault(d =>
                    !d.IsThis &&
                    string.Equals(d.Id, remembered.DeviceId, StringComparison.Ordinal) &&
                    string.Equals(d.UserId ?? meId, remembered.UserId, StringComparison.Ordinal));
                if (myMatch is not null)
                {
                    return new TargetResolutionResult(
                        DropTarget.ForOwnDevice(myMatch, meId),
                        PreviousTargetMissing: false,
                        WarningMessage: null);
                }

                var familyMatch = directory.FamilyDevices.FirstOrDefault(d =>
                    string.Equals(d.Id, remembered.DeviceId, StringComparison.Ordinal) &&
                    string.Equals(d.UserId, remembered.UserId, StringComparison.Ordinal));
                if (familyMatch is not null)
                {
                    return new TargetResolutionResult(
                        DropTarget.ForFamilyDevice(familyMatch),
                        PreviousTargetMissing: false,
                        WarningMessage: null);
                }
            }

            // Fail closed on ambiguous/missing ownership instead of risking cross-user misdelivery
            return MissingDeviceResult(remembered.DisplayName);
        }

        if (remembered.Kind == DropTargetKind.FamilyMember && !string.IsNullOrWhiteSpace(remembered.UserId))
        {
            var memberMatch = directory.FamilyMembers.FirstOrDefault(m =>
                string.Equals(m.UserId, remembered.UserId, StringComparison.Ordinal));
            if (memberMatch is not null)
            {
                return new TargetResolutionResult(
                    DropTarget.ForFamilyMember(memberMatch),
                    PreviousTargetMissing: false,
                    WarningMessage: null);
            }

            return new TargetResolutionResult(
                SelectedTarget: null,
                PreviousTargetMissing: true,
                WarningMessage: $"上次选择的家人「{remembered.DisplayName}」已不在可用列表中，请重新选择发送目标。");
        }

        return new TargetResolutionResult(null, PreviousTargetMissing: false, WarningMessage: null);
    }

    /// <summary>
    /// Own devices that may be offered as send targets: everything in <c>MyDevices</c> except this device.
    /// Used by the send picker so the local machine is never selectable as a target.
    /// </summary>
    public static IReadOnlyList<DropDevice> SelectableOwnDevices(DropDeviceList directory)
        => directory.MyDevices.Where(d => !d.IsThis).ToList();

    public static bool IsTargetStillAvailable(DropTarget? target, DropDeviceList directory)
    {
        if (target is null) return false;
        var check = Resolve(target.ToSaved(), directory);
        return check.SelectedTarget is not null;
    }

    private static bool OwnUserMatches(string? rememberedUserId, string? actualOwnUserId)
    {
        // Fail closed if either userId is missing or mismatched (prevents cross-account collision on same deviceId)
        if (string.IsNullOrWhiteSpace(rememberedUserId) || string.IsNullOrWhiteSpace(actualOwnUserId))
        {
            return false;
        }
        return string.Equals(rememberedUserId, actualOwnUserId, StringComparison.Ordinal);
    }

    private static TargetResolutionResult MissingDeviceResult(string displayName) => new(
        SelectedTarget: null,
        PreviousTargetMissing: true,
        WarningMessage: $"上次选择的设备「{displayName}」已消失或被移除，请重新选择目标设备（不会自动改发给其他设备）。");
}
