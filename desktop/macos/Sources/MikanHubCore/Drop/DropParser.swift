import Foundation

/// 宽松解析 `/api/drop/*` 响应：以 `family-hub/drop-relay.js` 当前字段为准，兼容服务端保留的旧别名
/// （`thisDeviceId` / `mine` / `family`），未知字段忽略、缺失字段安全降级。
public enum DropParser {
    public static func directory(_ root: [String: Any], fallbackCurrentDeviceId: String?) -> DropDirectory {
        var me: DropUser?
        if let meObj = JSONValue.object(root, "me") {
            let id = JSONValue.string(meObj, "id") ?? JSONValue.string(meObj, "userId") ?? ""
            let name = JSONValue.string(meObj, "displayName") ?? JSONValue.string(meObj, "name") ?? ""
            if !id.isEmpty || !name.isEmpty { me = DropUser(id: id, displayName: name) }
        }
        let currentDeviceId = JSONValue.string(root, "currentDeviceId") ?? JSONValue.string(root, "thisDeviceId") ?? fallbackCurrentDeviceId

        let myRaw = JSONValue.array(root, "myDevices") ?? JSONValue.array(root, "mine") ?? []
        let myDevices = myRaw.map { device($0, defaultUserId: me?.id, defaultUserName: nil, currentDeviceId: currentDeviceId) }

        var familyDevices = (JSONValue.array(root, "familyDevices") ?? []).map {
            device($0, defaultUserId: nil, defaultUserName: nil, currentDeviceId: nil)
        }
        var members: [FamilyMember] = []
        var seen = Set<String>()

        for m in JSONValue.array(root, "familyMembers") ?? [] {
            let uid = JSONValue.string(m, "userId") ?? JSONValue.string(m, "id") ?? ""
            guard !uid.isEmpty, uid != me?.id, !seen.contains(uid) else { continue }
            seen.insert(uid)
            let name = JSONValue.string(m, "name") ?? JSONValue.string(m, "displayName") ?? JSONValue.string(m, "userName") ?? "家庭成员"
            let count = Int(JSONValue.int64(m, "devicesCount") ?? Int64(familyDevices.filter { $0.userId == uid }.count))
            let online = JSONValue.bool(m, "online") ?? familyDevices.contains { $0.userId == uid && $0.online }
            members.append(FamilyMember(userId: uid, name: name, devicesCount: count, hasOnlineDevice: online))
        }

        // 旧别名：family: [{ userId, userName, devices: [...] }]
        if familyDevices.isEmpty, members.isEmpty, let legacy = JSONValue.array(root, "family") {
            for f in legacy {
                let uid = JSONValue.string(f, "userId") ?? JSONValue.string(f, "id") ?? ""
                let uname = JSONValue.string(f, "userName") ?? JSONValue.string(f, "displayName") ?? JSONValue.string(f, "name") ?? "家庭成员"
                let devs = (JSONValue.array(f, "devices") ?? []).map { device($0, defaultUserId: uid, defaultUserName: uname, currentDeviceId: nil) }
                familyDevices.append(contentsOf: devs)
                if !uid.isEmpty, uid != me?.id, !seen.contains(uid) {
                    seen.insert(uid)
                    members.append(FamilyMember(userId: uid, name: uname, devicesCount: devs.count, hasOnlineDevice: devs.contains { $0.online }))
                }
            }
        }

        // 有设备但未出现在 familyMembers 里的家人也补进「家人」分组
        for d in familyDevices {
            guard let uid = d.userId, !uid.isEmpty, uid != me?.id, !seen.contains(uid) else { continue }
            seen.insert(uid)
            let devs = familyDevices.filter { $0.userId == uid }
            members.append(FamilyMember(userId: uid, name: d.userName ?? "家庭成员", devicesCount: devs.count, hasOnlineDevice: devs.contains { $0.online }))
        }

        return DropDirectory(me: me, currentDeviceId: currentDeviceId, myDevices: myDevices, familyDevices: familyDevices, familyMembers: members)
    }

    static func device(_ el: [String: Any], defaultUserId: String?, defaultUserName: String?, currentDeviceId: String?) -> DropDevice {
        let id = JSONValue.string(el, "id") ?? JSONValue.string(el, "deviceId") ?? ""
        let name = JSONValue.string(el, "name") ?? JSONValue.string(el, "deviceName") ?? JSONValue.string(el, "displayName") ?? "未命名设备"
        let isThis = JSONValue.bool(el, "isThis") ?? JSONValue.bool(el, "isCurrent")
            ?? (currentDeviceId.map { !$0.isEmpty && $0 == id } ?? false)
        return DropDevice(
            id: id,
            name: name,
            platform: JSONValue.string(el, "platform") ?? "other",
            online: JSONValue.bool(el, "online") ?? false,
            lastSeenAt: JSONValue.int64(el, "lastSeenAt") ?? 0,
            isThis: isThis,
            userId: JSONValue.string(el, "userId") ?? JSONValue.string(el, "ownerUserId") ?? defaultUserId,
            userName: JSONValue.string(el, "userName") ?? JSONValue.string(el, "ownerName") ?? defaultUserName
        )
    }

    /// `{ item: {...} }` 或直接是条目对象。
    public static func itemResponse(_ root: [String: Any]) throws -> DropItem {
        let el = JSONValue.object(root, "item") ?? root
        guard let parsed = item(el) else { throw MikanHubError.invalidResponse("服务器返回的条目缺少 id") }
        return parsed
    }

    public static func items(_ root: [String: Any]) -> [DropItem] {
        (JSONValue.array(root, "items") ?? []).compactMap { item($0) }
    }

    public static func item(_ el: [String: Any]) -> DropItem? {
        guard let id = JSONValue.string(el, "id"), !id.isEmpty else { return nil }
        let fromObj = JSONValue.object(el, "from")
        let toObj = JSONValue.object(el, "to")
        let from = DropParty(
            userId: JSONValue.string(fromObj, "userId") ?? JSONValue.string(el, "fromUserId"),
            userName: JSONValue.string(fromObj, "userName") ?? JSONValue.string(el, "fromUserName"),
            deviceId: JSONValue.string(fromObj, "deviceId") ?? JSONValue.string(el, "fromDeviceId"),
            deviceName: JSONValue.string(fromObj, "deviceName") ?? JSONValue.string(el, "fromDeviceName")
        )
        let to = DropParty(
            userId: JSONValue.string(toObj, "userId") ?? JSONValue.string(el, "toUserId"),
            userName: JSONValue.string(toObj, "userName") ?? JSONValue.string(el, "toUserName"),
            deviceId: JSONValue.string(toObj, "deviceId") ?? JSONValue.string(el, "toDeviceId"),
            deviceName: JSONValue.string(toObj, "deviceName") ?? JSONValue.string(el, "toDeviceName")
        )
        let text = JSONValue.string(el, "text")
        let kind = JSONValue.string(el, "kind") ?? (text != nil ? "text" : "file")
        return DropItem(
            id: id,
            kind: kind,
            text: text,
            filename: JSONValue.string(el, "filename") ?? JSONValue.string(el, "fileName"),
            mimeType: JSONValue.string(el, "mimeType") ?? JSONValue.string(el, "mime"),
            size: JSONValue.int64(el, "size") ?? JSONValue.int64(el, "sizeBytes") ?? 0,
            from: from,
            to: to,
            toAnyDevice: JSONValue.bool(el, "toAnyDevice") ?? ((to.deviceId ?? "").isEmpty),
            outgoing: JSONValue.bool(el, "outgoing") ?? false,
            incoming: JSONValue.bool(el, "incoming") ?? false,
            toThisDevice: JSONValue.bool(el, "toThisDevice") ?? false,
            createdAt: JSONValue.int64(el, "createdAt") ?? 0,
            expiresAt: JSONValue.int64(el, "expiresAt") ?? 0
        )
    }

    /// 把一个完整 SSE 事件（事件名 + data）转成强类型事件；data 不是合法 JSON 时返回 nil（忽略该事件，不崩溃）。
    public static func event(name: String, data: String) -> DropEvent? {
        let obj: [String: Any]? = data.isEmpty ? [:] : (try? JSONSerialization.jsonObject(with: Data(data.utf8))) as? [String: Any]
        switch name {
        case "ready":
            let user = JSONValue.object(obj, "user")
            return .ready(userId: JSONValue.string(user, "id"), deviceId: JSONValue.string(obj, "deviceId"))
        case "drop":
            guard let o = obj, let it = item(o) else { return nil }
            return .drop(it)
        case "delete", "drop-delete":
            guard let id = JSONValue.string(obj, "id"), !id.isEmpty else { return nil }
            return .delete(id: id)
        case "devices":
            return .devicesChanged
        case "device_removed":
            return .deviceRemoved(deviceId: JSONValue.string(obj, "deviceId"))
        default:
            return .unknown(name: name)
        }
    }
}
