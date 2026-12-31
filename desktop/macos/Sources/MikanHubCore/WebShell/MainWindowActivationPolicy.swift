import Foundation

/// Core-owned mirror of the app activation policy so the state machine can be
/// unit-tested without AppKit. The app layer maps it to `NSApplication.ActivationPolicy`.
public enum AppActivationMode: String, Sendable, Equatable, Hashable {
    case regular
    case accessory
}

/// Events the app layer feeds into the policy. Window ids are opaque strings.
public enum MainWindowEvent: Sendable, Equatable, Hashable {
    case windowOpened(String)
    case windowClosed(String)
    case windowHidden(String)
    case appReopen
    case quitRequested
}

/// What the app layer should apply after an event.
public struct MainWindowActivationOutput: Sendable, Equatable {
    public let mode: AppActivationMode
    public let showsDockIcon: Bool
    /// True only for `appReopen` when no main window is visible: the app must show it.
    public let shouldShowMainWindow: Bool
    public let isTerminating: Bool

    public init(mode: AppActivationMode, showsDockIcon: Bool, shouldShowMainWindow: Bool, isTerminating: Bool) {
        self.mode = mode
        self.showsDockIcon = showsDockIcon
        self.shouldShowMainWindow = shouldShowMainWindow
        self.isTerminating = isTerminating
    }
}

/// Pure state machine: the app is `.regular` (Dock icon) while at least one main
/// window is visible and returns to `.accessory` (menu bar only) when the last one
/// closes or hides. Visible windows are a set, so repeated events are idempotent.
/// After `quitRequested` every further event is ignored.
public struct MainWindowActivationPolicy: Sendable, Equatable {
    public private(set) var visibleWindowIDs: Set<String>
    public private(set) var isTerminating: Bool

    public init() {
        self.visibleWindowIDs = []
        self.isTerminating = false
    }

    public var mode: AppActivationMode {
        visibleWindowIDs.isEmpty ? .accessory : .regular
    }

    public mutating func handle(_ event: MainWindowEvent) -> MainWindowActivationOutput {
        if isTerminating {
            return output(mode: mode, showMainWindow: false)
        }
        switch event {
        case .windowOpened(let id):
            visibleWindowIDs.insert(id)
            return output(mode: mode, showMainWindow: false)
        case .windowClosed(let id), .windowHidden(let id):
            visibleWindowIDs.remove(id)
            return output(mode: mode, showMainWindow: false)
        case .appReopen:
            let needsWindow: Bool = visibleWindowIDs.isEmpty
            return output(mode: .regular, showMainWindow: needsWindow)
        case .quitRequested:
            isTerminating = true
            return output(mode: mode, showMainWindow: false)
        }
    }

    private func output(mode: AppActivationMode, showMainWindow: Bool) -> MainWindowActivationOutput {
        let showsDock: Bool = mode == .regular
        return MainWindowActivationOutput(
            mode: mode,
            showsDockIcon: showsDock,
            shouldShowMainWindow: showMainWindow,
            isTerminating: isTerminating
        )
    }
}
