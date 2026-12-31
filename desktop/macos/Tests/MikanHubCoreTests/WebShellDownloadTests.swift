import XCTest
@testable import MikanHubCore

final class WebShellDownloadTests: XCTestCase {
    private let downloads: URL = URL(fileURLWithPath: "/tmp/mikanhub-tests/Downloads", isDirectory: true)

    private func planner(existing: Set<String>) -> WebShellDownloadPlanner {
        let names: Set<String> = existing
        return WebShellDownloadPlanner(downloadsDirectory: downloads) { url in
            names.contains(url.lastPathComponent)
        }
    }

    func testRejectsForwardAndBackslashTraversal() {
        XCTAssertThrowsError(try WebShellDownloadPlanner.sanitizedFileName("../../etc/passwd")) { error in
            XCTAssertEqual(error as? WebShellDownloadError, .pathTraversal("../../etc/passwd"))
        }
        XCTAssertThrowsError(try WebShellDownloadPlanner.sanitizedFileName("..\\win.ini")) { error in
            XCTAssertEqual(error as? WebShellDownloadError, .pathTraversal("..\\win.ini"))
        }
    }

    func testRejectsDotAndDotDot() {
        XCTAssertThrowsError(try WebShellDownloadPlanner.sanitizedFileName("."))
        XCTAssertThrowsError(try WebShellDownloadPlanner.sanitizedFileName(".."))
    }

    func testStripsControlCharactersColonAndLeadingDots() throws {
        XCTAssertEqual(try WebShellDownloadPlanner.sanitizedFileName("a\u{0}b\u{7}c.txt"), "abc.txt")
        XCTAssertEqual(try WebShellDownloadPlanner.sanitizedFileName("time 12:30.txt"), "time 12_30.txt")
        XCTAssertEqual(try WebShellDownloadPlanner.sanitizedFileName("...hidden.txt"), "hidden.txt")
    }

    func testEmptyNameFallsBackToDownload() throws {
        XCTAssertEqual(try WebShellDownloadPlanner.sanitizedFileName(""), "download")
        XCTAssertEqual(try WebShellDownloadPlanner.sanitizedFileName("\u{1}\u{2}"), "download")
        XCTAssertEqual(try WebShellDownloadPlanner.sanitizedFileName("..."), "download")
    }

    func testCapsMultiByteNameAt255BytesKeepingExtension() throws {
        let stem: String = String(repeating: "橘", count: 200)
        let name: String = try WebShellDownloadPlanner.sanitizedFileName(stem + ".pdf")
        XCTAssertLessThanOrEqual(name.utf8.count, 255)
        XCTAssertTrue(name.hasSuffix(".pdf"))
        XCTAssertTrue(name.hasPrefix("橘"))
    }

    func testDestinationWithoutConflict() throws {
        let url: URL = try planner(existing: []).destination(forSuggestedName: "report.pdf")
        XCTAssertEqual(url.lastPathComponent, "report.pdf")
        XCTAssertEqual(url.deletingLastPathComponent().standardizedFileURL.path, downloads.standardizedFileURL.path)
    }

    func testConflictNumbering() throws {
        let existing: Set<String> = ["report.pdf", "report (1).pdf"]
        let url: URL = try planner(existing: existing).destination(forSuggestedName: "report.pdf")
        XCTAssertEqual(url.lastPathComponent, "report (2).pdf")
    }

    func testThrowsAfter999Conflicts() {
        var existing: Set<String> = ["a.txt"]
        for index in 1...999 {
            existing.insert("a (\(index)).txt")
        }
        XCTAssertThrowsError(try planner(existing: existing).destination(forSuggestedName: "a.txt")) { error in
            XCTAssertEqual(error as? WebShellDownloadError, .tooManyConflicts("a.txt"))
        }
    }

    func testTraversalNeverReachesFileSystem() {
        let probe: WebShellDownloadPlanner = WebShellDownloadPlanner(downloadsDirectory: downloads) { _ in
            return true
        }
        XCTAssertThrowsError(try probe.destination(forSuggestedName: "../outside.txt")) { error in
            XCTAssertEqual(error as? WebShellDownloadError, .pathTraversal("../outside.txt"))
        }
    }

    func testDestinationParentIsDownloadsDirectory() throws {
        let url: URL = try planner(existing: []).destination(forSuggestedName: "..hidden")
        XCTAssertEqual(url.lastPathComponent, "hidden")
        XCTAssertEqual(url.deletingLastPathComponent().standardizedFileURL.path, downloads.standardizedFileURL.path)
    }
}
