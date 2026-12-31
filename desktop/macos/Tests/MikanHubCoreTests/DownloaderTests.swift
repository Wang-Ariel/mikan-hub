import Foundation
@testable import MikanHubCore
import XCTest

final class DownloaderTests: XCTestCase {
    func testSanitizeBlocksTraversalAndHiddenNames() {
        XCTAssertEqual(FileNameSanitizer.sanitize("../../etc/passwd", fallback: "f"), "passwd")
        XCTAssertEqual(FileNameSanitizer.sanitize("..\\..\\Windows\\win.ini", fallback: "f"), "win.ini")
        XCTAssertEqual(FileNameSanitizer.sanitize("..", fallback: "f.bin"), "f.bin")
        XCTAssertEqual(FileNameSanitizer.sanitize("...", fallback: "f.bin"), "f.bin")
        XCTAssertEqual(FileNameSanitizer.sanitize(".bashrc", fallback: "f"), "bashrc", "不生成隐藏文件")
        XCTAssertEqual(FileNameSanitizer.sanitize("a\u{0}b\u{7}c.txt", fallback: "f"), "abc.txt")
        XCTAssertEqual(FileNameSanitizer.sanitize("time 12:30.txt", fallback: "f"), "time 12_30.txt")
        XCTAssertEqual(FileNameSanitizer.sanitize("  name.txt.  ", fallback: "f"), "name.txt")
        XCTAssertEqual(FileNameSanitizer.sanitize(nil, fallback: "drop-file.bin"), "drop-file.bin")
        XCTAssertEqual(FileNameSanitizer.sanitize("cafe\u{301}.txt", fallback: "f"), "caf\u{e9}.txt", "统一为 NFC")
    }

    func testSanitizeTruncatesLongNamesKeepingExtension() {
        let long = String(repeating: "很", count: 200) + ".pdf"
        let out = FileNameSanitizer.sanitize(long, fallback: "f")
        XCTAssertLessThanOrEqual(out.utf8.count, FileNameSanitizer.maxNameBytes)
        XCTAssertTrue(out.hasSuffix(".pdf"))
        XCTAssertEqual(FileNameSanitizer.numbered("a.tar.gz", 2), "a.tar (2).gz")
        XCTAssertEqual(FileNameSanitizer.numbered("README", 1), "README (1)")
    }

    func testContentDispositionParsing() {
        XCTAssertEqual(AtomicDownloader.contentDispositionFilename("attachment; filename=\"a_.txt\"; filename*=UTF-8''%E4%B8%AD.txt"), "中.txt")
        XCTAssertEqual(AtomicDownloader.contentDispositionFilename("attachment; filename=\"plain.txt\""), "plain.txt")
        XCTAssertNil(AtomicDownloader.contentDispositionFilename(nil))
    }

    private func request() -> URLRequest {
        URLRequest(url: URL(string: "https://hub.example.com/api/drop/items/\(Fixtures.itemId)/file")!)
    }

    private func leftovers(_ dir: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".part") }
    }

    func testDownloadWritesAtomicallyWithCollisionSafeNames() async throws {
        let t = MockTransport()
        let dir = try makeTempDir("atomic")
        try write("existing", to: dir.appendingPathComponent("photo.jpg"))
        t.downloadHandler = { _ in (Data("abc".utf8), HTTPResponse(status: 200, headers: ["Content-Length": "3", "Content-Disposition": "attachment; filename=\"x.jpg\""])) }
        let first = try await AtomicDownloader.download(transport: t, request: request(), to: dir, suggestedName: "photo.jpg", expectedSize: 3)
        XCTAssertEqual(first.lastPathComponent, "photo (1).jpg", "不覆盖已有文件")
        XCTAssertEqual(try String(contentsOf: dir.appendingPathComponent("photo.jpg"), encoding: .utf8), "existing")
        let second = try await AtomicDownloader.download(transport: t, request: request(), to: dir, suggestedName: nil, expectedSize: nil)
        XCTAssertEqual(second.lastPathComponent, "x.jpg", "没有条目名时使用 Content-Disposition")
        XCTAssertTrue(try leftovers(dir).isEmpty)
    }

    func testLengthConflictIsRejectedWithoutLeftovers() async throws {
        let t = MockTransport()
        let dir = try makeTempDir("conflict")
        t.downloadHandler = { _ in (Data("abc".utf8), HTTPResponse(status: 200, headers: ["Content-Length": "3"])) }
        await assertThrowsAsync(try await AtomicDownloader.download(transport: t, request: self.request(), to: dir, suggestedName: "a.bin", expectedSize: 4))
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty, "声明大小冲突时不留下任何文件")
    }

    func testTruncatedTransferIsRejected() async throws {
        let t = MockTransport()
        let dir = try makeTempDir("trunc")
        t.downloadHandler = { _ in (Data("ab".utf8), HTTPResponse(status: 200, headers: ["Content-Length": "3"])) }
        await assertThrowsAsync(try await AtomicDownloader.download(transport: t, request: self.request(), to: dir, suggestedName: "a.bin", expectedSize: nil)) { error in
            XCTAssertTrue((error as? MikanHubError)?.errorDescription?.contains("不完整") == true)
        }
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)

        t.downloadHandler = { _ in (Data("abcd".utf8), HTTPResponse(status: 200)) }
        await assertThrowsAsync(try await AtomicDownloader.download(transport: t, request: self.request(), to: dir, suggestedName: "a.bin", expectedSize: 3))
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
    }

    func testEmptyAndErrorResponses() async throws {
        let t = MockTransport()
        let dir = try makeTempDir("err")
        t.downloadHandler = { _ in (Data(), HTTPResponse(status: 200)) }
        await assertThrowsAsync(try await AtomicDownloader.download(transport: t, request: self.request(), to: dir, suggestedName: "a.bin", expectedSize: nil))
        t.downloadHandler = { _ in (nil, Fixtures.json(404, ["statusCode": 404, "error": "not_found", "message": "条目不存在或已过期"])) }
        await assertThrowsAsync(try await AtomicDownloader.download(transport: t, request: self.request(), to: dir, suggestedName: "a.bin", expectedSize: nil)) { error in
            XCTAssertEqual((error as? MikanHubError)?.errorDescription, "条目不存在或已过期")
        }
        t.downloadHandler = { _ in (Data("x".utf8), HTTPResponse(status: 200)) }
        await assertThrowsAsync(try await AtomicDownloader.download(transport: t, request: self.request(), to: dir, suggestedName: "a.bin", expectedSize: DropClient.maxFileBytes + 1))
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
    }

    func testMoveExclusiveNeverOverwrites() throws {
        let dir = try makeTempDir("excl")
        try write("keep", to: dir.appendingPathComponent("a.txt"))
        let src = dir.appendingPathComponent(".src.part")
        try write("new", to: src)
        let out = try AtomicDownloader.moveExclusive(src, into: dir, name: "a.txt")
        XCTAssertEqual(out.lastPathComponent, "a (1).txt")
        XCTAssertEqual(try String(contentsOf: dir.appendingPathComponent("a.txt"), encoding: .utf8), "keep")
        XCTAssertFalse(FileManager.default.fileExists(atPath: src.path))
    }
}
