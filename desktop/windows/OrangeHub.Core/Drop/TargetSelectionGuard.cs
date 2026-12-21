using OrangeHub.Core.Config;

namespace OrangeHub.Core.Drop;

public sealed record TargetResolutionResult(
    DropTarget? SelectedTarget,
    bool PreviousTargetMissing,
    string? WarningMessage
);

/// <summary>
/// Resolves a remembered target against the latest device/member directory.
/// Strictly refuses to silently redirect when a previously chosen device or family member disappears.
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
            var myMatch = directory.MyDevices.FirstOrDefault(d =>
                !d.IsThis && string.Equals(d.Id, remembered.DeviceId, StringComparison.Ordinal));
            if (myMatch is not null)
            {
                return new TargetResolutionResult(DropTarget.ForDevice(myMatch), PreviousTargetMissing: false, WarningMessage: null);
            }

            var familyMatch = directory.FamilyDevices.FirstOrDefault(d =>
                string.Equals(d.Id, remembered.DeviceId, StringComparison.Ordinal) &&
                (string.IsNullOrWhiteSpace(remembered.UserId) || string.Equals(d.UserId, remembered.UserId, StringComparison.Ordinal)));
            if (familyMatch is not null)
            {
                return new TargetResolutionResult(DropTarget.ForDevice(familyMatch), PreviousTargetMissing: false, WarningMessage: null);
            }

            return new TargetResolutionResult(
                SelectedTarget: null,
                PreviousTargetMissing: true,
                WarningMessage: $"上次选择的设备「{remembered.DisplayName}」已消失或被移除，请重新选择目标设备（不会自动改发给其他设备）。");
        }

        if (remembered.Kind == DropTargetKind.FamilyMember && !string.IsNullOrWhiteSpace(remembered.UserId))
        {
            var memberMatch = directory.FamilyMembers.FirstOrDefault(m =>
                string.Equals(m.UserId, remembered.UserId, StringComparison.Ordinal));
            if (memberMatch is not null)
            {
                return new TargetResolutionResult(DropTarget.ForFamilyMember(memberMatch), PreviousTargetMissing: false, WarningMessage: null);
            }

            return new TargetResolutionResult(
                SelectedTarget: null,
                PreviousTargetMissing: true,
                WarningMessage: $"上次选择的家人「{remembered.DisplayName}」已不在可用列表中，请重新选择发送目标。");
        }

        return new TargetResolutionResult(null, PreviousTargetMissing: false, WarningMessage: null);
    }

    public static bool IsTargetStillAvailable(DropTarget? target, DropDeviceList directory)
    {
        if (target is null) return false;
        var check = Resolve(target.ToSaved(), directory);
        return check.SelectedTarget is not null;
    }
}
