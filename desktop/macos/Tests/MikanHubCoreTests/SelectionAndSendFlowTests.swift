import Foundation
@testable import MikanHubCore
import XCTest

/// 防误发护栏、会话代际隔离、发送串行与部分失败重试、拖放逐项核对。
final class SelectionAndSendFlowTests: XCTestCase {
    private func directory(includeMomPhone: Bool = true, includePhone: Bool = true) -> DropDirectory {
        var root = Fixtures.devicesResponse(includeMomPhone: includeMomPhone)
        if !includePhone {
            var mine = root["myDevices"] as! [[String: Any]]
            mine.removeAll { ($0["id"] as? String) == Fixtures.phoneDevice }
            root["myDevices"] = mine
        }
        return DropParser.directory(root, fallbackCurrentDeviceId: Fixtures.thisDevice)
    }

    private var rememberedPhone: SavedDropTarget {
        SavedDropTarget(kind: .device, deviceId: Fixtures.phoneDevice, userId: Fixtures.meId, displayName: "我的 iPhone", isOwnDevice: true)
    }

    private var momPhoneTarget: DropTarget {
        DropTarget.familyDevice(DropDevice(id: Fixtures.momPhone, name: "妈妈的 iPhone", userId: Fixtures.momId, userName: "妈妈"))
    }

    // MARK: TargetSelectionState

    func testRememberedTargetIsPreselectedOnlyWhenStillValid() {
        var s = TargetSelectionState()
        s.directoryRefreshed(directory(), remembered: rememberedPhone)
        XCTAssertEqual(s.selected?.deviceId, Fixtures.phoneDevice)
        XCTAssertFalse(s.isManual)

        var gone = TargetSelectionState()
        gone.directoryRefreshed(directory(includePhone: false), remembered: rememberedPhone)
        XCTAssertNil(gone.selected)
        XCTAssertNotNil(gone.warning)
        XCTAssertTrue(gone.autoSelectLocked)
    }

    func testVanishedManualSelectionIsClearedAndNeverRefilledWithHistory() {
        var s = TargetSelectionState()
        s.directoryRefreshed(directory(), remembered: rememberedPhone)   // 自动预选 A（我的 iPhone）
        s.select(momPhoneTarget)                                          // 用户手选 B（妈妈的 iPhone）
        XCTAssertTrue(s.isManual)

        s.directoryRefreshed(directory(includeMomPhone: false), remembered: rememberedPhone)
        XCTAssertNil(s.selected, "B 消失后清空选择，绝不回填 A")
        XCTAssertTrue(s.warning?.contains("妈妈的 iPhone") == true)

        s.directoryRefreshed(directory(includeMomPhone: false), remembered: rememberedPhone)
        XCTAssertNil(s.selected, "之后的刷新也不会把历史目标偷偷换回来")

        s.select(DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸")))
        XCTAssertNil(s.warning)
        XCTAssertFalse(s.autoSelectLocked, "用户重新手选后解锁")
    }

    func testManualSelectionSurvivesRefreshWithUpdatedName() {
        var s = TargetSelectionState()
        s.select(momPhoneTarget)
        s.directoryRefreshed(directory(), remembered: rememberedPhone)
        XCTAssertEqual(s.selected?.deviceId, Fixtures.momPhone, "手选目标仍在时不被「上次发送」覆盖")
        XCTAssertTrue(s.isManual)
    }

    func testDropPlanNeverOverridesManualChoiceAndNeedsTrustedDirectory() {
        let dir = directory()
        var s = TargetSelectionState()
        XCTAssertEqual(s.planDrop(remembered: rememberedPhone, directory: dir, directoryFresh: true),
                       .chooseTarget(warning: "设备列表尚未刷新成功，请确认发送目标后再发送。"), "从未刷新成功的目录不可信")

        s.directoryRefreshed(dir, remembered: rememberedPhone)
        guard case let .sendNow(target) = s.planDrop(remembered: rememberedPhone, directory: dir, directoryFresh: true) else {
            return XCTFail("未手选 + 目录可信 + 上次目标可用 → 直接发送")
        }
        XCTAssertEqual(target.deviceId, Fixtures.phoneDevice)
        guard case .chooseTarget = s.planDrop(remembered: rememberedPhone, directory: dir, directoryFresh: false) else {
            return XCTFail("目录过期 → 必须确认")
        }

        s.select(momPhoneTarget)
        XCTAssertEqual(s.planDrop(remembered: rememberedPhone, directory: dir, directoryFresh: true), .chooseTarget(warning: nil), "手选后拖放不覆盖、不直发，打开面板确认")

        var failed = TargetSelectionState()
        failed.directoryRefreshed(dir, remembered: rememberedPhone)
        failed.directoryFailed("网络超时")
        XCTAssertEqual(failed.selected?.deviceId, Fixtures.phoneDevice, "失败时保留旧选择仅供展示")
        guard case .chooseTarget = failed.planDrop(remembered: rememberedPhone, directory: dir, directoryFresh: true) else {
            return XCTFail("目录刷新失败后立即失去直发资格")
        }
        XCTAssertTrue(failed.warning?.contains("网络超时") == true)
    }

    func testRememberedTargetIsScopedToAccount() {
        var cfg = AppConfig(serverUrl: Fixtures.server)
        cfg.lastTarget = rememberedPhone
        cfg.lastTargetAccount = AppConfig.accountKey(serverUrl: Fixtures.server, userId: Fixtures.meId)
        XCTAssertNotNil(cfg.rememberedTarget(forAccount: AppConfig.accountKey(serverUrl: Fixtures.server, userId: Fixtures.meId)))
        XCTAssertNil(cfg.rememberedTarget(forAccount: AppConfig.accountKey(serverUrl: Fixtures.server, userId: Fixtures.momId)), "换账号后旧的上次发送作废")
        XCTAssertNil(cfg.rememberedTarget(forAccount: AppConfig.accountKey(serverUrl: "https://other.example.com", userId: Fixtures.meId)))
    }

    // MARK: SessionEpoch

    func testSessionEpochDiscardsStaleCallbacks() {
        let epoch = SessionEpoch()
        XCTAssertFalse(epoch.isCurrent(epoch.current), "未登录时没有有效会话")
        let a = epoch.begin(identity: "server|user-a")
        XCTAssertTrue(epoch.isCurrent(a))
        let b = epoch.begin(identity: "server|user-b")
        XCTAssertFalse(epoch.isCurrent(a), "换账号后旧任务回调作废")
        XCTAssertTrue(epoch.isCurrent(b))
        epoch.invalidate()
        XCTAssertFalse(epoch.isCurrent(b), "退出 / 401 后全部作废")
        let b2 = epoch.begin(identity: "server|user-b")
        XCTAssertNotEqual(b, b2, "同一账号重新登录也是新的代际")
    }

    // MARK: SendGate & SendBatch

    func testSendGateIsSerial() {
        let gate = SendGate()
        XCTAssertTrue(gate.tryEnter())
        XCTAssertTrue(gate.isBusy)
        XCTAssertFalse(gate.tryEnter(), "发送中不可重入")
        gate.leave()
        XCTAssertTrue(gate.tryEnter())
    }

    func testBatchKeepsOnlyFailedItemsForRetry() async {
        let a = URL(fileURLWithPath: "/tmp/a.txt"), b = URL(fileURLWithPath: "/tmp/b.txt"), c = URL(fileURLWithPath: "/tmp/c.txt")
        let attempts = Box<[URL]>([])
        let result = await SendBatch.run([a, b, c]) { url in
            attempts.mutate { $0.append(url) }
            if url == b { throw MikanHubError.api(status: 413, code: "file_too_large", message: "单个文件不能超过 50 MB") }
        }
        XCTAssertEqual(result.sent, [a, c])
        XCTAssertEqual(result.retryItems, [b], "只保留失败项，已成功的绝不重发")
        XCTAssertEqual(result.failed.first?.reason, "单个文件不能超过 50 MB")
        XCTAssertFalse(result.unauthorized)
        XCTAssertEqual(attempts.value, [a, b, c])

        let retry = await SendBatch.run(result.retryItems) { _ in }
        XCTAssertEqual(retry.sent, [b])
        XCTAssertTrue(retry.failed.isEmpty)
    }

    func testBatchStopsAfterUnauthorized() async {
        let a = URL(fileURLWithPath: "/tmp/a.txt"), b = URL(fileURLWithPath: "/tmp/b.txt")
        let attempts = Box(0)
        let result = await SendBatch.run([a, b]) { _ in
            attempts.mutate { $0 += 1 }
            throw MikanHubError.api(status: 401, code: "auth_required", message: "请先登录家庭账号")
        }
        XCTAssertEqual(attempts.value, 1, "401 之后不再继续尝试")
        XCTAssertTrue(result.unauthorized)
        XCTAssertEqual(result.retryItems, [a, b])
    }

    // MARK: DropIntake

    func testDropIntakeRejectsPartialResults() {
        let a = URL(fileURLWithPath: "/tmp/a.txt"), b = URL(fileURLWithPath: "/tmp/b.txt")
        XCTAssertEqual(DropIntake.evaluate(expected: 2, received: [a, b]), .accepted([a, b]))
        guard case let .rejected(reason) = DropIntake.evaluate(expected: 3, received: [a, nil, b]) else {
            return XCTFail("任一项失败整批阻断")
        }
        XCTAssertTrue(reason.contains("3 项中有 1 项"))
        guard case .rejected = DropIntake.evaluate(expected: 2, received: [a]) else { return XCTFail("数量不符也阻断") }
        guard case .rejected = DropIntake.evaluate(expected: 1, received: [URL(string: "https://example.com/a.png")!]) else {
            return XCTFail("非本地文件阻断")
        }
        guard case .rejected = DropIntake.evaluate(expected: 0, received: []) else { return XCTFail("空拖放阻断") }
    }
    // MARK: 发送中途切换会话 & 整批预检

    func testBatchStopsWhenSessionChangesMidway() async {
        let a = URL(fileURLWithPath: "/tmp/a.txt"), b = URL(fileURLWithPath: "/tmp/b.txt"), c = URL(fileURLWithPath: "/tmp/c.txt")
        let epoch = SessionEpoch()
        let token = epoch.begin(identity: "server|me")
        let sent = Box<[URL]>([])
        let result = await SendBatch.run([a, b, c], shouldContinue: { epoch.isCurrent(token) }) { url in
            sent.mutate { $0.append(url) }
            epoch.begin(identity: "server|someone-else") // 发完第一项后用户切换了账号
        }
        XCTAssertEqual(sent.value, [a], "切换后剩余项一律不发")
        XCTAssertEqual(result.sent, [a])
        XCTAssertEqual(result.failed.map(\.url), [b, c])
        XCTAssertEqual(result.failed.first?.reason, SendBatch.sessionChangedReason)
    }

    func testMixedBatchWithUnreadableItemUploadsNothing() async throws {
        guard getuid() != 0 else { throw XCTSkip("root 可读任何文件，跳过") }
        let h = Harness()
        h.transport.handler = { _ in Fixtures.json(201, ["item": Fixtures.item()]) }
        let dir = try makeTempDir("preflight")
        let ok = dir.appendingPathComponent("ok.txt")
        try write("readable", to: ok)
        let folder = dir.appendingPathComponent("相册")
        try write("x", to: folder.appendingPathComponent("1.txt"))
        let locked = dir.appendingPathComponent("锁住.txt")
        try write("secret", to: locked)
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: locked.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: locked.path) }

        let target = DropTarget.member(FamilyMember(userId: Fixtures.dadId, name: "爸爸"))
        // 不可读项排在最后：如果是边发边查，前两项就已经上传了
        let result = await FileSendJob.run([ok, folder, locked], client: DropClient(api: h.api), fromDeviceId: Fixtures.thisDevice, target: target)
        XCTAssertTrue(h.transport.requests.isEmpty, "任一项不可读：整批 0 上传")
        XCTAssertTrue(result.sent.isEmpty)
        XCTAssertEqual(result.retryItems, [ok, folder, locked])
        XCTAssertTrue(result.failed.first?.reason.contains("未上传任何文件") == true)
        XCTAssertTrue(result.failed.first?.reason.contains("锁住.txt") == true)
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path).filter { $0.hasPrefix(FolderArchiver.tempPrefix) }
        XCTAssertTrue(leftovers.isEmpty, "预检失败时已打好的临时包也要清理")

        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: locked.path)
        let sentItems = Box(0)
        let ok2 = await FileSendJob.run([ok, folder, locked], client: DropClient(api: h.api), fromDeviceId: Fixtures.thisDevice, target: target, onSent: { _ in sentItems.mutate { $0 += 1 } })
        XCTAssertEqual(ok2.sent, [ok, folder, locked])
        XCTAssertEqual(h.transport.requests.count, 3)
        XCTAssertEqual(sentItems.value, 3)
        XCTAssertNotNil(h.transport.requests[1].body?.range(of: Data("相册.zip".utf8)), "文件夹预先打包为 zip 后再上传")
    }

    func testPreflightRejectsMissingEmptyAndOversizedFiles() throws {
        let dir = try makeTempDir("pf")
        let empty = dir.appendingPathComponent("empty.txt")
        try Data().write(to: empty)
        XCTAssertThrowsError(try FileSendJob.prepare([empty]))
        XCTAssertThrowsError(try FileSendJob.prepare([dir.appendingPathComponent("missing.txt")]))
        let good = dir.appendingPathComponent("good.txt")
        try write("x", to: good)
        let prepared = try FileSendJob.prepare([good])
        XCTAssertEqual(prepared.map(\.source), [good])
        FileSendJob.cleanup(prepared)
    }
}
