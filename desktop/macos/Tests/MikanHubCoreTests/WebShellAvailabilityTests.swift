import XCTest
@testable import MikanHubCore

final class WebShellAvailabilityTests: XCTestCase {
    private let server = URL(string: "https://mikanhub.local:8443/")!

    func testWebKitUnavailableOffersBrowserFallbackButRequiresChoice() throws {
        let failure = WebShellFailure.webKitUnavailable(detail: "init failed")
        let presentation = try XCTUnwrap(WebShellAvailability.presentation(for: failure, serverURL: server))
        XCTAssertTrue(presentation.requiresUserChoice)
        XCTAssertTrue(presentation.actions.contains(.openInDefaultBrowser(server)))
        XCTAssertTrue(presentation.actions.contains(.dismiss))
        XCTAssertFalse(presentation.title.isEmpty)
    }

    func testLoadFailureIsSurfacedWithRetryFirst() throws {
        let failure = WebShellFailure.loadFailed(code: NSURLErrorCannotConnectToHost, domain: NSURLErrorDomain, description: "offline")
        let presentation = try XCTUnwrap(WebShellAvailability.presentation(for: failure, serverURL: server))
        XCTAssertEqual(presentation.actions.first, .retry)
        XCTAssertTrue(presentation.actions.contains(.openInDefaultBrowser(server)))
        XCTAssertTrue(presentation.message.contains("offline"))
    }

    func testContentProcessCrashIsSurfaced() throws {
        let presentation = try XCTUnwrap(WebShellAvailability.presentation(for: .webContentProcessTerminated, serverURL: server))
        XCTAssertTrue(presentation.requiresUserChoice)
        XCTAssertTrue(presentation.actions.contains(.retry))
    }

    func testCancelledAndPolicyInterruptedLoadsAreNotErrors() {
        let cancelled = WebShellFailure.loadFailed(code: NSURLErrorCancelled, domain: NSURLErrorDomain, description: "cancelled")
        XCTAssertNil(WebShellAvailability.presentation(for: cancelled, serverURL: server))
        let interrupted = WebShellFailure.loadFailed(code: 102, domain: "WebKitErrorDomain", description: "interrupted")
        XCTAssertNil(WebShellAvailability.presentation(for: interrupted, serverURL: server))
        XCTAssertFalse(WebShellAvailability.isIgnorableLoadError(code: 102, domain: NSURLErrorDomain))
        XCTAssertFalse(WebShellAvailability.isIgnorableLoadError(code: NSURLErrorCancelled, domain: "WebKitErrorDomain"))
    }

    func testNoSilentFallbackEveryRealFailureNeedsUserChoice() {
        let failures: [WebShellFailure] = [
            .webKitUnavailable(detail: "x"),
            .loadFailed(code: NSURLErrorTimedOut, domain: NSURLErrorDomain, description: "timeout"),
            .webContentProcessTerminated,
        ]
        for failure in failures {
            let presentation: WebShellFailurePresentation? = WebShellAvailability.presentation(for: failure, serverURL: server)
            XCTAssertNotNil(presentation)
            XCTAssertEqual(presentation?.requiresUserChoice, true)
            XCTAssertGreaterThan(presentation?.actions.count ?? 0, 1)
        }
    }
}
