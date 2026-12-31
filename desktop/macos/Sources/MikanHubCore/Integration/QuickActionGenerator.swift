import Foundation

/// 生成 Finder 右键「快速操作 → 小橘传书」（Automator `.workflow` 服务包，安装到 `~/Library/Services`）。
/// 动作是一段「运行 Shell 脚本」，把选中的文件 / 文件夹交给 Mikan Hub（`open -b <bundleId> <paths>`），
/// 由已在运行的 App 通过 `application(_:open:)` 接收并弹出发送面板。脚本只接受绝对路径、不拼接任何外部字符串。
public enum QuickActionGenerator {
    public static let defaultMenuTitle = "小橘传书"
    public static let bundleIdPattern = "^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$"

    public static func servicesDirectory(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
        home.appendingPathComponent("Library", isDirectory: true).appendingPathComponent("Services", isDirectory: true)
    }

    public static func workflowURL(menuTitle: String = defaultMenuTitle, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
        servicesDirectory(home: home).appendingPathComponent("\(menuTitle).workflow", isDirectory: true)
    }

    public static func isValidBundleId(_ id: String) -> Bool {
        id.range(of: bundleIdPattern, options: .regularExpression) != nil
    }

    /// Shell 脚本：拒绝非绝对路径（防止以 `-` 开头的名字被当成 open 的参数），然后整体交给 App。
    public static func shellScript(bundleId: String) throws -> String {
        guard isValidBundleId(bundleId) else {
            throw MikanHubError.validation("应用标识「\(bundleId)」格式无效")
        }
        return """
        # Mikan Hub 小橘传书：把 Finder 选中的文件或文件夹交给 Mikan Hub 菜单栏应用
        [ "$#" -gt 0 ] || exit 0
        for f in "$@"; do
          case "$f" in
            /*) ;;
            *) echo "Mikan Hub: 仅支持绝对路径" >&2; exit 64 ;;
          esac
        done
        exec /usr/bin/open -b '\(bundleId)' "$@"
        """
    }

    public static func infoPlist(menuTitle: String) -> [String: Any] {
        [
            "NSServices": [
                [
                    "NSMenuItem": ["default": menuTitle],
                    "NSMessage": "runWorkflowAsService",
                    "NSRequiredContext": ["NSApplicationIdentifier": "com.apple.finder"],
                    "NSSendFileTypes": ["public.item", "public.folder"],
                ] as [String: Any],
            ],
        ]
    }

    public static func documentPlist(bundleId: String, menuTitle: String) throws -> [String: Any] {
        let script = try shellScript(bundleId: bundleId)
        let actionUUID = UUID().uuidString
        let inputUUID = UUID().uuidString
        let outputUUID = UUID().uuidString
        let action: [String: Any] = [
            "AMAccepts": [
                "Container": "List",
                "Optional": true,
                "Types": ["com.apple.cocoa.string"],
            ] as [String: Any],
            "AMActionVersion": "2.0.3",
            "AMApplication": ["Automator"],
            "AMParameterProperties": [
                "COMMAND_STRING": [String: Any](),
                "CheckedForUserDefaultShell": [String: Any](),
                "inputMethod": [String: Any](),
                "shell": [String: Any](),
                "source": [String: Any](),
            ] as [String: Any],
            "AMProvides": [
                "Container": "List",
                "Types": ["com.apple.cocoa.string"],
            ] as [String: Any],
            "ActionBundlePath": "/System/Library/Automator/Run Shell Script.action",
            "ActionName": "Run Shell Script",
            "ActionParameters": [
                "COMMAND_STRING": script,
                "CheckedForUserDefaultShell": true,
                "inputMethod": 1, // 作为参数传入（"$@"）
                "shell": "/bin/zsh",
                "source": "",
            ] as [String: Any],
            "BundleIdentifier": "com.apple.RunShellScript",
            "CFBundleVersion": "2.0.3",
            "CanShowSelectedItemsWhenRun": false,
            "CanShowWhenRun": true,
            "Category": ["AMCategoryUtilities"],
            "Class Name": "RunShellScriptAction",
            "InputUUID": inputUUID,
            "Keywords": ["Shell", "Script", "Command", "Run", "Unix"],
            "OutputUUID": outputUUID,
            "UUID": actionUUID,
            "UnlocalizedApplications": ["Automator"],
            "arguments": [String: Any](),
            "isViewVisible": 1,
            "location": "309.000000:253.000000",
        ]
        return [
            "AMApplicationBuild": "523",
            "AMApplicationVersion": "2.10",
            "AMDocumentVersion": "2",
            "actions": [
                [
                    "action": action,
                    "isViewVisible": 1,
                ] as [String: Any],
            ],
            "connectors": [String: Any](),
            "workflowMetaData": [
                "applicationBundleIDsByPath": [String: Any](),
                "applicationPaths": [String](),
                "inputTypeIdentifier": "com.apple.Automator.fileSystemObject",
                "outputTypeIdentifier": "com.apple.Automator.nothing",
                "presentationMode": 15,
                "processesInput": 0,
                "serviceInputTypeIdentifier": "com.apple.Automator.fileSystemObject",
                "serviceOutputTypeIdentifier": "com.apple.Automator.nothing",
                "serviceProcessesInput": 0,
                "systemImageName": "NSActionTemplate",
                "useAutomaticInputType": 0,
                "workflowTypeIdentifier": "com.apple.Automator.servicesMenu",
            ] as [String: Any],
        ]
    }

    /// 写出完整 `.workflow` 包（先写临时目录再整体替换，安装中途失败不会留下半个服务）。
    @discardableResult
    public static func install(bundleId: String, menuTitle: String = defaultMenuTitle, home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> URL {
        let fm = FileManager.default
        let dest = workflowURL(menuTitle: menuTitle, home: home)
        let services = dest.deletingLastPathComponent()
        try fm.createDirectory(at: services, withIntermediateDirectories: true)
        // 已存在同名工作流时先核实归属：不是 Mikan Hub 生成的就拒绝覆盖，绝不替换用户自己的工作流
        if fm.fileExists(atPath: dest.path) || (try? fm.destinationOfSymbolicLink(atPath: dest.path)) != nil {
            guard ownership(of: dest, bundleId: bundleId) == .ours else {
                throw MikanHubError.validation("「\(menuTitle).workflow」已存在且不是由 Mikan Hub 生成的，未覆盖；如需安装请先在 ~/Library/Services 中自行处理同名工作流")
            }
        }
        let staging = services.appendingPathComponent(".\(menuTitle)-\(SecureRandom.hex(6)).workflow", isDirectory: true)
        let contents = staging.appendingPathComponent("Contents", isDirectory: true)
        do {
            try fm.createDirectory(at: contents, withIntermediateDirectories: true)
            let info = try PropertyListSerialization.data(fromPropertyList: infoPlist(menuTitle: menuTitle), format: .xml, options: 0)
            try info.write(to: contents.appendingPathComponent("Info.plist"), options: [.atomic])
            let doc = try PropertyListSerialization.data(fromPropertyList: try documentPlist(bundleId: bundleId, menuTitle: menuTitle), format: .xml, options: 0)
            try doc.write(to: contents.appendingPathComponent("document.wflow"), options: [.atomic])
            if fm.fileExists(atPath: dest.path) {
                _ = try fm.replaceItemAt(dest, withItemAt: staging)
            } else {
                try fm.moveItem(at: staging, to: dest)
            }
        } catch {
            try? fm.removeItem(at: staging)
            if let e = error as? MikanHubError { throw e }
            throw MikanHubError.io("安装 Finder 快速操作失败：\(error.localizedDescription)")
        }
        return dest
    }

    public enum Ownership: Equatable, Sendable {
        case absent
        case ours
        case foreign
    }

    /// 解析 document.wflow：工作流必须恰好是一个「运行 Shell 脚本」动作，且脚本与本 App 生成的完全一致才算我们的。
    public static func ownership(of workflow: URL, bundleId: String) -> Ownership {
        let fm = FileManager.default
        if let attrs = try? fm.attributesOfItem(atPath: workflow.path), (attrs[.type] as? FileAttributeType) == .typeSymbolicLink {
            return .foreign
        }
        guard fm.fileExists(atPath: workflow.path) else { return .absent }
        let docURL = workflow.appendingPathComponent("Contents/document.wflow")
        guard let data = try? Data(contentsOf: docURL),
              let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any],
              let actions = plist["actions"] as? [[String: Any]], actions.count == 1,
              let action = actions[0]["action"] as? [String: Any],
              (action["BundleIdentifier"] as? String) == "com.apple.RunShellScript",
              let params = action["ActionParameters"] as? [String: Any],
              let command = params["COMMAND_STRING"] as? String,
              let expected = try? shellScript(bundleId: bundleId),
              command == expected
        else { return .foreign }
        return .ours
    }

    public static func isInstalled(bundleId: String, menuTitle: String = defaultMenuTitle, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> Bool {
        ownership(of: workflowURL(menuTitle: menuTitle, home: home), bundleId: bundleId) == .ours
    }

    /// 只删除我们自己生成的服务包（校验 document.wflow 内含本 App 的 bundleId），不误删用户同名的其他工作流。
    public static func uninstall(bundleId: String, menuTitle: String = defaultMenuTitle, home: URL = FileManager.default.homeDirectoryForCurrentUser) throws {
        let fm = FileManager.default
        let dest = workflowURL(menuTitle: menuTitle, home: home)
        switch ownership(of: dest, bundleId: bundleId) {
        case .absent:
            return
        case .foreign:
            throw MikanHubError.validation("「\(menuTitle).workflow」不是由 Mikan Hub 生成的，未删除，请在 Finder 中手动处理")
        case .ours:
            break
        }
        do {
            try fm.removeItem(at: dest)
        } catch {
            throw MikanHubError.io("卸载 Finder 快速操作失败：\(error.localizedDescription)")
        }
    }
}

/// 外部唤起动作。`mikanhub://` 深链只做「打开面板 / 预览剪贴板」，**绝不**携带文件路径——
/// 否则任何网页都能诱导 App 发送本机任意文件。文件只来自 Finder / 拖放 / `open` 交给 App 的文件 URL。
public enum LaunchAction: Equatable, Sendable {
    case showPanel
    case sendClipboard
    case sendFiles([URL])
    case ignored(String)
}

public enum LaunchRouter {
    public static let scheme = "mikanhub"

    public static func route(_ urls: [URL]) -> [LaunchAction] {
        var files: [URL] = []
        var actions: [LaunchAction] = []
        for u in urls {
            if u.isFileURL {
                files.append(u)
            } else {
                actions.append(route(deepLink: u))
            }
        }
        if !files.isEmpty { actions.append(.sendFiles(files)) }
        return actions
    }

    public static func route(deepLink url: URL) -> LaunchAction {
        guard (url.scheme ?? "").lowercased() == scheme else { return .ignored("不支持的链接") }
        let target = (url.host ?? url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))).lowercased()
        switch target {
        case "", "open", "show":
            return .showPanel
        case "clipboard", "send-clipboard":
            return .sendClipboard
        default:
            return .ignored("未知操作：\(target)")
        }
    }

    /// 命令行：`MikanHub --send <path> [path …]`（调试 / 脚本用），同样只接受绝对路径。
    public static func route(arguments: [String]) -> [LaunchAction] {
        guard let i = arguments.firstIndex(of: "--send") else { return [] }
        let paths = arguments[(i + 1)...].filter { $0.hasPrefix("/") }
        guard !paths.isEmpty else { return [] }
        return [.sendFiles(paths.map { URL(fileURLWithPath: $0) })]
    }
}
