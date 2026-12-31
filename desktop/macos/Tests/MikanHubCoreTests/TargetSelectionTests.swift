import Foundation
@testable import MikanHubCore
import XCTest

final class TargetSelectionTests: XCTestCase {
    private func directory(phoneOnline: Bool = true, includeMomPhone: Bool = true) -> DropDirectory {
        DropParser.directory(Fixtures.devicesResponse(phoneOnline: phoneOnline, includeMomPhone: includeMomPhone), fallbackCurrentDeviceId: Fixtures.thisDevice)
    }

    private var savedPhone: SavedDropTarget {
        SavedDropTarget(kind: .device, deviceId: Fixtures.phoneDevice, userId: Fixtures.meId, displayName: "我的 iPhone", isOwnDevice: true)
    }

    private var savedMomPhone: SavedDropTarget {
        SavedDropTarget(kind: .device, deviceId: Fixtures.momPhone, userId: Fixtures.momId, displayName: "妈妈 · 妈妈的 iPhone", isOwnDevice: false)
    }

    func testRememberedOwnDeviceResolves() {
        let r = TargetSelectionGuard.resolve(savedPhone, in: directory())
        XCTAssertEqual(r.target?.deviceId, Fixtures.phoneDevice)
        XCTAssertEqual(r.target?.userId, Fixtures.meId)
        XCTAssertTrue(r.target?.isOwnDevice == true)
        XCTAssertFalse(r.previousTargetMissing)
        XCTAssertNil(r.warning)
    }

    func testMissingDeviceWarnsAndNeverRedirects() {
        let root = Fixtures.devicesResponse()
        var mine = root["myDevices"] as! [[String: Any]]
        mine.removeLast()
        var changed = root
        changed["myDevices"] = mine
        let dir = DropParser.directory(changed, fallbackCurrentDeviceId: Fixtures.thisDevice)
        let r = TargetSelectionGuard.resolve(savedPhone, in: dir)
        XCTAssertNil(r.target, "设备消失时不能自动改发给其他设备")
        XCTAssertTrue(r.previousTargetMissing)
        XCTAssertTrue(r.warning?.contains("我的 iPhone") == true)
    }

    func testSameDeviceIdUnderAnotherUserIsNotAccepted() {
        // 设备标识只在账号内唯一：别人名下同 ID 的设备绝不能当成「我的 iPhone」
        let impostor = SavedDropTarget(kind: .device, deviceId: Fixtures.momPhone, userId: Fixtures.meId, displayName: "我的旧手机", isOwnDevice: true)
        XCTAssertNil(TargetSelectionGuard.resolve(impostor, in: directory()).target)
        let wrongOwner = SavedDropTarget(kind: .device, deviceId: Fixtures.momPhone, userId: Fixtures.dadId, displayName: "爸爸的手机", isOwnDevice: false)
        XCTAssertNil(TargetSelectionGuard.resolve(wrongOwner, in: directory()).target)
    }

    func testThisMacIsNeverATarget() {
        let selfTarget = SavedDropTarget(kind: .device, deviceId: Fixtures.thisDevice, userId: Fixtures.meId, displayName: "本机", isOwnDevice: true)
        XCTAssertNil(TargetSelectionGuard.resolve(selfTarget, in: directory()).target)
        let groups = TargetGrouping.sections(directory: directory(), remembered: nil).sections
        let ids = groups.flatMap { $0.options.compactMap(\.target.deviceId) }
        XCTAssertFalse(ids.contains(Fixtures.thisDevice))
    }

    func testOwnDeviceWithoutUserIdFailsClosed() {
        let legacy = SavedDropTarget(kind: .device, deviceId: Fixtures.phoneDevice, userId: nil, displayName: "我的 iPhone", isOwnDevice: true)
        XCTAssertNil(TargetSelectionGuard.resolve(legacy, in: directory()).target)
        let legacyNoFlag = SavedDropTarget(kind: .device, deviceId: Fixtures.phoneDevice, userId: Fixtures.meId, displayName: "我的 iPhone", isOwnDevice: nil)
        XCTAssertEqual(TargetSelectionGuard.resolve(legacyNoFlag, in: directory()).target?.isOwnDevice, true)
        let legacyNoFlagNoUser = SavedDropTarget(kind: .device, deviceId: Fixtures.phoneDevice, userId: nil, displayName: "我的 iPhone", isOwnDevice: nil)
        XCTAssertNil(TargetSelectionGuard.resolve(legacyNoFlagNoUser, in: directory()).target)
    }

    func testFamilyDeviceAndMemberResolution() {
        XCTAssertEqual(TargetSelectionGuard.resolve(savedMomPhone, in: directory()).target?.displayName, "妈妈 · 妈妈的 iPhone")
        XCTAssertNil(TargetSelectionGuard.resolve(savedMomPhone, in: directory(includeMomPhone: false)).target)

        let dad = SavedDropTarget(kind: .familyMember, deviceId: nil, userId: Fixtures.dadId, displayName: "爸爸", isOwnDevice: false)
        XCTAssertEqual(TargetSelectionGuard.resolve(dad, in: directory()).target?.kind, .familyMember)
        let gone = SavedDropTarget(kind: .familyMember, deviceId: nil, userId: "user-gone", displayName: "外婆", isOwnDevice: false)
        let r = TargetSelectionGuard.resolve(gone, in: directory())
        XCTAssertNil(r.target)
        XCTAssertTrue(r.warning?.contains("外婆") == true)
    }

    func testGroupingOrderAndRecentSection() {
        let (sections, resolution) = TargetGrouping.sections(directory: directory(), remembered: savedMomPhone)
        XCTAssertEqual(sections.map(\.kind), [.recent, .myDevices, .familyDevices, .familyMembers])
        XCTAssertEqual(sections.map(\.title), ["上次发送", "我的设备", "家人设备", "家人（不限设备）"])
        XCTAssertEqual(sections[0].options.first?.target.deviceId, Fixtures.momPhone)
        XCTAssertTrue(sections[2].options.first?.isRecent == true)
        XCTAssertNotNil(resolution.target)
        XCTAssertEqual(sections[3].options.map(\.target.userId), [Fixtures.dadId, Fixtures.momId].sorted { a, b in
            let na = a == Fixtures.dadId ? "爸爸" : "妈妈"
            let nb = b == Fixtures.dadId ? "爸爸" : "妈妈"
            return na.localizedStandardCompare(nb) == .orderedAscending
        })
        XCTAssertTrue(sections[3].options.first { $0.target.userId == Fixtures.dadId }?.subtitle.contains("暂无设备") == true)
    }

    func testGroupingWithoutRememberedHasNoRecentSection() {
        let (sections, resolution) = TargetGrouping.sections(directory: directory(), remembered: nil)
        XCTAssertFalse(sections.contains { $0.kind == .recent })
        XCTAssertNil(resolution.target)
        XCTAssertNil(resolution.warning)
    }

    func testOnlineDevicesSortFirst() {
        let dir = DropDirectory(
            me: DropUser(id: Fixtures.meId, displayName: "我"),
            currentDeviceId: Fixtures.thisDevice,
            myDevices: [
                DropDevice(id: "aaaaaaaaaaaaaaaa1", name: "旧 iPad", online: false, lastSeenAt: 999),
                DropDevice(id: "aaaaaaaaaaaaaaaa2", name: "iPhone", online: true, lastSeenAt: 1),
                DropDevice(id: "aaaaaaaaaaaaaaaa3", name: "Android", online: false, lastSeenAt: 5_000),
            ],
            familyDevices: [],
            familyMembers: []
        )
        let mine = TargetGrouping.sections(directory: dir, remembered: nil).sections.first { $0.kind == .myDevices }
        XCTAssertEqual(mine?.options.map(\.target.displayName), ["iPhone", "Android", "旧 iPad"])
    }

    func testTargetMatchesRequiresCompositeIdentity() {
        let a = DropTarget(kind: .device, deviceId: "d", userId: "u1", displayName: "x", isOwnDevice: false)
        XCTAssertTrue(a.matches(DropTarget(kind: .device, deviceId: "d", userId: "u1", displayName: "renamed", isOwnDevice: false)))
        XCTAssertFalse(a.matches(DropTarget(kind: .device, deviceId: "d", userId: "u2", displayName: "x", isOwnDevice: false)))
        XCTAssertFalse(a.matches(DropTarget(kind: .device, deviceId: "d", userId: "u1", displayName: "x", isOwnDevice: true)))
        XCTAssertFalse(a.matches(DropTarget(kind: .device, deviceId: "d", userId: nil, displayName: "x", isOwnDevice: false)))
        XCTAssertFalse(a.matches(nil))
    }

    func testSendPlannerOnlySendsDirectlyWithFreshValidTarget() {
        XCTAssertEqual(SendPlanner.plan(remembered: savedPhone, directory: directory(), directoryFresh: true), .sendNow(DropTarget.ownDevice(directory().myDevices[1], ownerUserId: Fixtures.meId)))
        if case .sendNow = SendPlanner.plan(remembered: savedPhone, directory: directory(), directoryFresh: false) {
            XCTFail("目录过期时不能直接发送")
        }
        if case .sendNow = SendPlanner.plan(remembered: savedPhone, directory: nil, directoryFresh: true) {
            XCTFail("没有目录时不能直接发送")
        }
        XCTAssertEqual(SendPlanner.plan(remembered: nil, directory: directory(), directoryFresh: true), .chooseTarget(warning: nil))
        guard case let .chooseTarget(warning) = SendPlanner.plan(remembered: savedMomPhone, directory: directory(includeMomPhone: false), directoryFresh: true) else {
            return XCTFail("目标消失时必须让用户重新选择")
        }
        XCTAssertNotNil(warning)
    }

    func testToSavedRoundTrip() {
        let t = DropTarget.familyDevice(DropDevice(id: Fixtures.momPhone, name: "iPhone", userId: Fixtures.momId, userName: "妈妈"))
        let saved = t.toSaved()
        XCTAssertEqual(saved.kind, .device)
        XCTAssertEqual(saved.isOwnDevice, false)
        XCTAssertEqual(saved.displayName, "妈妈 · iPhone")
        let data = try? JSONEncoder().encode(saved)
        XCTAssertEqual(try? JSONDecoder().decode(SavedDropTarget.self, from: data ?? Data()), saved)
    }
}
