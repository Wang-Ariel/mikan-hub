import Foundation
@testable import MikanHubCore
import XCTest

final class QuickActionAndLaunchTests: XCTestCase {
    private let bundleId = "org.mikanhub.mac"

    func testShellScriptOnlyForwardsAbsolutePathsToTheApp() throws {
        let script = try QuickActionGenerator.shellScript(bundleId: bundleId)
        XCTAssertTrue(script.contains("exec /usr/bin/open -b 'org.mikanhub.mac' \"$@\""))
        XCTAssertTrue(script.contains("/*) ;;"), "只放行绝对路径")
        XCTAssertTrue(script.contains("exit 64"))
        XCTAssertFalse(script.contains("eval"))
        XCTAssertThrowsError(try QuickActionGenerator.shellScript(bundleId: "org.x'; rm -rf ~; '"), "Bundle ID 注入被拒绝")
        XCTAssertThrowsError(try QuickActionGenerator.shellScript(bundleId: "nodots"))
    }

    func testShellScriptBehaviourWithRealShell() throws {
        #if os(macOS)
        let script = try QuickActionGenerator.shellScript(bundleId: bundleId)
            .replacingOccurrences(of: "exec /usr/bin/open -b 'org.mikanhub.mac' \"$@\"", with: "printf '%s\\n' \"$@\"")
        func run(_ args: [String]) throws -> (Int32, String) {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/zsh")
            p.arguments = ["-c", script, "quick-action"] + args
            let pipe = Pipe()
            p.standardOutput = pipe
            p.standardError = FileHandle.nullDevice
            try p.run()
            p.waitUntilExit()
            let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            return (p.terminationStatus, out)
        }
        let ok = try run(["/tmp/a b.txt", "/tmp/文件夹"])
        XCTAssertEqual(ok.0, 0)
        XCTAssertEqual(ok.1, "/tmp/a b.txt\n/tmp/文件夹\n", "带空格与中文的路径原样传递")
        XCTAssertEqual(try run(["-a", "/tmp/x"]).0, 64, "以 - 开头的参数被拒绝，不会被当成 open 的选项")
        XCTAssertEqual(try run([]).0, 0, "无输入时安静退出")
        #else
        throw XCTSkip("仅 macOS")
        #endif
    }

    func testInfoPlistDeclaresFinderServiceForFilesAndFolders() throws {
        let info = QuickActionGenerator.infoPlist(menuTitle: "小橘传书")
        let services = try XCTUnwrap(info["NSServices"] as? [[String: Any]])
        let svc = try XCTUnwrap(services.first)
        XCTAssertEqual((svc["NSMenuItem"] as? [String: String])?["default"], "小橘传书")
        XCTAssertEqual(svc["NSMessage"] as? String, "runWorkflowAsService")
        XCTAssertEqual(svc["NSSendFileTypes"] as? [String], ["public.item", "public.folder"])
        XCTAssertEqual((svc["NSRequiredContext"] as? [String: String])?["NSApplicationIdentifier"], "com.apple.finder")
    }

    func testDocumentPlistIsAValidServicesWorkflow() throws {
        let doc = try QuickActionGenerator.documentPlist(bundleId: bundleId, menuTitle: "小橘传书")
        let data = try PropertyListSerialization.data(fromPropertyList: doc, format: .xml, options: 0)
        let reparsed = try XCTUnwrap(try PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any])
        let meta = try XCTUnwrap(reparsed["workflowMetaData"] as? [String: Any])
        XCTAssertEqual(meta["workflowTypeIdentifier"] as? String, "com.apple.Automator.servicesMenu")
        XCTAssertEqual(meta["serviceInputTypeIdentifier"] as? String, "com.apple.Automator.fileSystemObject")
        let actions = try XCTUnwrap(reparsed["actions"] as? [[String: Any]])
        let action = try XCTUnwrap(actions.first?["action"] as? [String: Any])
        XCTAssertEqual(action["BundleIdentifier"] as? String, "com.apple.RunShellScript")
        let params = try XCTUnwrap(action["ActionParameters"] as? [String: Any])
        XCTAssertEqual(params["inputMethod"] as? Int, 1, "以参数形式传入选中项")
        XCTAssertEqual(params["shell"] as? String, "/bin/zsh")
        XCTAssertEqual(params["COMMAND_STRING"] as? String, try QuickActionGenerator.shellScript(bundleId: bundleId))
        let uuid = try XCTUnwrap(action["UUID"] as? String)
        XCTAssertNotNil(UUID(uuidString: uuid))
    }

    func testInstallReplaceAndUninstallInTemporaryHome() throws {
        let home = try makeTempDir("home")
        defer { try? FileManager.default.removeItem(at: home) }
        XCTAssertFalse(QuickActionGenerator.isInstalled(bundleId: bundleId, home: home))
        let url = try QuickActionGenerator.install(bundleId: bundleId, home: home)
        XCTAssertEqual(url.path, home.appendingPathComponent("Library/Services/小橘传书.workflow").path)
        XCTAssertTrue(QuickActionGenerator.isInstalled(bundleId: bundleId, home: home))
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.appendingPathComponent("Contents/Info.plist").path))
        // 再装一次（升级）走原子替换，不留下临时目录
        _ = try QuickActionGenerator.install(bundleId: bundleId, home: home)
        let services = try FileManager.default.contentsOfDirectory(atPath: QuickActionGenerator.servicesDirectory(home: home).path)
        XCTAssertEqual(services, ["小橘传书.workflow"])
        try QuickActionGenerator.uninstall(bundleId: bundleId, home: home)
        XCTAssertFalse(QuickActionGenerator.isInstalled(bundleId: bundleId, home: home))
        XCTAssertNoThrow(try QuickActionGenerator.uninstall(bundleId: bundleId, home: home), "未安装时卸载是空操作")
    }

    func testUninstallRefusesForeignWorkflowWithSameName() throws {
        let home = try makeTempDir("home2")
        defer { try? FileManager.default.removeItem(at: home) }
        let foreign = QuickActionGenerator.workflowURL(home: home).appendingPathComponent("Contents/document.wflow")
        try write("<plist>someone else's workflow</plist>", to: foreign)
        XCTAssertThrowsError(try QuickActionGenerator.uninstall(bundleId: bundleId, home: home))
        XCTAssertTrue(FileManager.default.fileExists(atPath: foreign.path), "不误删用户自己的同名工作流")
    }

    // MARK: Launch routing

    func testDeepLinksNeverCarryFilePaths() {
        XCTAssertEqual(LaunchRouter.route(deepLink: URL(string: "mikanhub://open")!), .showPanel)
        XCTAssertEqual(LaunchRouter.route(deepLink: URL(string: "mikanhub://")!), .showPanel)
        XCTAssertEqual(LaunchRouter.route(deepLink: URL(string: "mikanhub://clipboard")!), .sendClipboard)
        XCTAssertEqual(LaunchRouter.route(deepLink: URL(string: "MIKANHUB://Send-Clipboard")!), .sendClipboard)
        guard case .ignored = LaunchRouter.route(deepLink: URL(string: "mikanhub://send?path=/etc/hosts")!) else {
            return XCTFail("深链不能触发发送任意文件")
        }
        guard case .ignored = LaunchRouter.route(deepLink: URL(string: "https://hub.example.com/open")!) else {
            return XCTFail("其他 scheme 忽略")
        }
    }

    func testFileURLsAreGroupedIntoOneSendAction() {
        let a = URL(fileURLWithPath: "/tmp/a.txt")
        let b = URL(fileURLWithPath: "/tmp/folder", isDirectory: true)
        let actions = LaunchRouter.route([a, URL(string: "mikanhub://open")!, b])
        XCTAssertEqual(actions, [.showPanel, .sendFiles([a, b])])
    }

    func testCommandLineSendAcceptsOnlyAbsolutePaths() {
        XCTAssertEqual(LaunchRouter.route(arguments: ["MikanHub", "--send", "/tmp/a.txt", "relative.txt", "-x"]), [.sendFiles([URL(fileURLWithPath: "/tmp/a.txt")])])
        XCTAssertEqual(LaunchRouter.route(arguments: ["MikanHub"]), [])
        XCTAssertEqual(LaunchRouter.route(arguments: ["MikanHub", "--send"]), [])
    }
    func testInstallRefusesToOverwriteForeignWorkflow() throws {
        let home = try makeTempDir("home3")
        defer { try? FileManager.default.removeItem(at: home) }
        let foreignDoc = QuickActionGenerator.workflowURL(home: home).appendingPathComponent("Contents/document.wflow")
        try write("<plist>someone else's workflow</plist>", to: foreignDoc)
        XCTAssertEqual(QuickActionGenerator.ownership(of: QuickActionGenerator.workflowURL(home: home), bundleId: bundleId), .foreign)
        XCTAssertThrowsError(try QuickActionGenerator.install(bundleId: bundleId, home: home))
        XCTAssertEqual(try String(contentsOf: foreignDoc, encoding: .utf8), "<plist>someone else's workflow</plist>", "用户自己的同名工作流原样保留")
        XCTAssertFalse(QuickActionGenerator.isInstalled(bundleId: bundleId, home: home))

        // 另一个 App（不同 bundleId）生成的同名工作流也不算我们的
        let home2 = try makeTempDir("home4")
        defer { try? FileManager.default.removeItem(at: home2) }
        try QuickActionGenerator.install(bundleId: "org.example.other", home: home2)
        XCTAssertEqual(QuickActionGenerator.ownership(of: QuickActionGenerator.workflowURL(home: home2), bundleId: bundleId), .foreign)
        XCTAssertThrowsError(try QuickActionGenerator.install(bundleId: bundleId, home: home2))
        XCTAssertThrowsError(try QuickActionGenerator.uninstall(bundleId: bundleId, home: home2))
    }
}
