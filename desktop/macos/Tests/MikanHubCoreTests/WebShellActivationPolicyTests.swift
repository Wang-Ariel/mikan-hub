import XCTest
@testable import MikanHubCore

final class WebShellActivationPolicyTests: XCTestCase {
    func testStartsAsAccessoryWithoutDockIcon() {
        let policy = MainWindowActivationPolicy()
        XCTAssertEqual(policy.mode, .accessory)
        XCTAssertTrue(policy.visibleWindowIDs.isEmpty)
    }

    func testOpeningWindowSwitchesToRegularWithDock() {
        var policy = MainWindowActivationPolicy()
        let output = policy.handle(.windowOpened("main"))
        XCTAssertEqual(output.mode, .regular)
        XCTAssertTrue(output.showsDockIcon)
        XCTAssertFalse(output.shouldShowMainWindow)
    }

    func testClosingLastWindowReturnsToAccessory() {
        var policy = MainWindowActivationPolicy()
        _ = policy.handle(.windowOpened("a"))
        _ = policy.handle(.windowOpened("b"))
        let afterFirst = policy.handle(.windowClosed("a"))
        XCTAssertEqual(afterFirst.mode, .regular)
        let afterLast = policy.handle(.windowClosed("b"))
        XCTAssertEqual(afterLast.mode, .accessory)
        XCTAssertFalse(afterLast.showsDockIcon)
    }

    func testHidingLastWindowReturnsToAccessory() {
        var policy = MainWindowActivationPolicy()
        _ = policy.handle(.windowOpened("main"))
        let output = policy.handle(.windowHidden("main"))
        XCTAssertEqual(output.mode, .accessory)
        XCTAssertFalse(output.showsDockIcon)
    }

    func testRepeatedEventsAreIdempotent() {
        var policy = MainWindowActivationPolicy()
        _ = policy.handle(.windowOpened("main"))
        _ = policy.handle(.windowOpened("main"))
        XCTAssertEqual(policy.visibleWindowIDs.count, 1)
        _ = policy.handle(.windowClosed("main"))
        let again = policy.handle(.windowClosed("main"))
        XCTAssertEqual(again.mode, .accessory)
        let unknown = policy.handle(.windowClosed("never-opened"))
        XCTAssertEqual(unknown.mode, .accessory)
    }

    func testReopenWithoutWindowRequestsMainWindow() {
        var policy = MainWindowActivationPolicy()
        let output = policy.handle(.appReopen)
        XCTAssertEqual(output.mode, .regular)
        XCTAssertTrue(output.showsDockIcon)
        XCTAssertTrue(output.shouldShowMainWindow)
    }

    func testReopenWithVisibleWindowDoesNotRequestAnother() {
        var policy = MainWindowActivationPolicy()
        _ = policy.handle(.windowOpened("main"))
        let output = policy.handle(.appReopen)
        XCTAssertEqual(output.mode, .regular)
        XCTAssertFalse(output.shouldShowMainWindow)
    }

    func testEventsAfterQuitAreIgnored() {
        var policy = MainWindowActivationPolicy()
        _ = policy.handle(.windowOpened("main"))
        let quit = policy.handle(.quitRequested)
        XCTAssertTrue(quit.isTerminating)
        let reopen = policy.handle(.appReopen)
        XCTAssertFalse(reopen.shouldShowMainWindow)
        XCTAssertTrue(reopen.isTerminating)
        _ = policy.handle(.windowClosed("main"))
        XCTAssertEqual(policy.visibleWindowIDs, ["main"])
    }
}
