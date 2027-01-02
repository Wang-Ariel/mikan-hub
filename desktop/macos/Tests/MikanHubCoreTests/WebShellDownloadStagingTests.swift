import XCTest
@testable import MikanHubCore

/// 真实文件系统上的主窗下载暂存：失败只清理自己的暂存目录，完成时独占移入、绝不覆盖（review M01 / M09）。
final class WebShellDownloadStagingTests: XCTestCase {
    private var root: URL = URL(fileURLWithPath: "/", isDirectory: true)
    private var downloads: URL = URL(fileURLWithPath: "/", isDirectory: true)

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("mikanhub-staging-\(UUID().uuidString)", isDirectory: true)
        downloads = root.appendingPathComponent("Downloads", isDirectory: true)
        try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func write(_ text: String, to url: URL) throws {
        try Data(text.utf8).write(to: url)
    }

    private func read(_ url: URL) throws -> String {
        String(decoding: try Data(contentsOf: url), as: UTF8.self)
    }

    func testStagingFileIsOutsideDownloadsAndDoesNotExistYet() throws {
        let staging: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "report.pdf", destinationDirectory: downloads)
        defer { try? staging.discard() }
        XCTAssertEqual(staging.fileName, "report.pdf")
        XCTAssertNotEqual(staging.directory.standardizedFileURL.path, downloads.standardizedFileURL.path)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staging.fileURL.path), "WebKit 要求下载目标事先不存在")
        XCTAssertTrue(FileManager.default.fileExists(atPath: staging.directory.path))
    }

    func testFailedDownloadNeverDeletesAFileThatAppearedInDownloads() throws {
        let staging: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "a.txt", destinationDirectory: downloads)
        // 选好名字之后，别的下载或 Finder 抢先在下载目录里放了同名文件。
        let sentinel: URL = downloads.appendingPathComponent("a.txt")
        try write("keep", to: sentinel)
        try write("partial", to: staging.fileURL)

        try staging.discard()

        XCTAssertFalse(FileManager.default.fileExists(atPath: staging.directory.path))
        XCTAssertEqual(try read(sentinel), "keep", "失败清理只能删除自己的暂存目录")
    }

    func testFinalizeNeverOverwritesAndNumbersConflicts() throws {
        let staging: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "a.txt", destinationDirectory: downloads)
        let sentinel: URL = downloads.appendingPathComponent("a.txt")
        try write("keep", to: sentinel)
        try write("new", to: staging.fileURL)

        let saved: URL = try staging.finalize()
        try staging.discard()

        XCTAssertEqual(saved.lastPathComponent, "a (1).txt")
        XCTAssertEqual(try read(saved), "new")
        XCTAssertEqual(try read(sentinel), "keep")
    }

    func testTwoConcurrentSameNameDownloadsGetDistinctFiles() throws {
        let first: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "photo.png", destinationDirectory: downloads)
        let second: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "photo.png", destinationDirectory: downloads)
        XCTAssertNotEqual(first.directory, second.directory, "每个下载都有独占的暂存目录")
        try write("one", to: first.fileURL)
        try write("two", to: second.fileURL)

        let a: URL = try first.finalize()
        let b: URL = try second.finalize()
        try first.discard()
        try second.discard()

        XCTAssertEqual(a.lastPathComponent, "photo.png")
        XCTAssertEqual(b.lastPathComponent, "photo (1).png")
        XCTAssertEqual(try read(a), "one")
        XCTAssertEqual(try read(b), "two")
    }

    func testTraversalNamesAreRejectedBeforeTouchingTheFileSystem() {
        XCTAssertThrowsError(try WebShellDownloadStaging.prepare(suggestedName: "../outside.txt", destinationDirectory: downloads)) { error in
            XCTAssertEqual(error as? WebShellDownloadError, .pathTraversal("../outside.txt"))
        }
    }

    func testDestinationIsFixedWhenTheDownloadStarts() throws {
        let other: URL = root.appendingPathComponent("Other", isDirectory: true)
        let staging: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "b.txt", destinationDirectory: downloads)
        // 下载进行中改了设置：新的下载用新目录，这一个仍去开始时的目录。
        let later: WebShellDownloadStaging = try WebShellDownloadStaging.prepare(suggestedName: "b.txt", destinationDirectory: other)
        try write("x", to: staging.fileURL)
        try write("y", to: later.fileURL)
        let saved: URL = try staging.finalize()
        let laterFinal: URL = try later.finalize()
        try staging.discard()
        try later.discard()
        XCTAssertEqual(saved.deletingLastPathComponent().standardizedFileURL.path, downloads.standardizedFileURL.path)
        XCTAssertEqual(laterFinal.deletingLastPathComponent().standardizedFileURL.path, other.standardizedFileURL.path)
    }
}
