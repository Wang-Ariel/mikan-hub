import Foundation
@testable import MikanHubCore
import XCTest

/// 测试用的独立 ZIP 读取器（只依赖 Foundation）：解析中央目录、读取本地头、解压并校验 CRC。
struct TestZipEntry {
    let nameBytes: [UInt8]
    let method: UInt16
    let flags: UInt16
    let crc: UInt32
    let data: Data
    let externalAttributes: UInt32
    var name: String { String(decoding: nameBytes, as: UTF8.self) }
}

enum TestZipReader {
    static func u16(_ d: Data, _ o: Int) -> UInt16 { UInt16(d[d.startIndex + o]) | (UInt16(d[d.startIndex + o + 1]) << 8) }
    static func u32(_ d: Data, _ o: Int) -> UInt32 { UInt32(u16(d, o)) | (UInt32(u16(d, o + 2)) << 16) }

    static func read(_ url: URL) throws -> [TestZipEntry] {
        let d = try Data(contentsOf: url)
        guard d.count >= 22 else { throw MikanHubError.io("zip too small") }
        var eocd = -1
        var i = d.count - 22
        while i >= 0 {
            if u32(d, i) == 0x0605_4B50 { eocd = i; break }
            i -= 1
        }
        guard eocd >= 0 else { throw MikanHubError.io("no EOCD") }
        let count = Int(u16(d, eocd + 10))
        var p = Int(u32(d, eocd + 16))
        var out: [TestZipEntry] = []
        for _ in 0..<count {
            guard u32(d, p) == 0x0201_4B50 else { throw MikanHubError.io("bad central header") }
            let flags = u16(d, p + 8)
            let method = u16(d, p + 10)
            let crc = u32(d, p + 16)
            let csize = Int(u32(d, p + 20))
            let usize = Int(u32(d, p + 24))
            let nlen = Int(u16(d, p + 28))
            let elen = Int(u16(d, p + 30))
            let clen = Int(u16(d, p + 32))
            let ext = u32(d, p + 38)
            let local = Int(u32(d, p + 42))
            let nameBytes = Array(d[(d.startIndex + p + 46)..<(d.startIndex + p + 46 + nlen)])
            guard u32(d, local) == 0x0403_4B50 else { throw MikanHubError.io("bad local header") }
            let lnlen = Int(u16(d, local + 26))
            let lelen = Int(u16(d, local + 28))
            let start = d.startIndex + local + 30 + lnlen + lelen
            let raw = d[start..<(start + csize)]
            var payload = Data(raw)
            if method == 8 {
                payload = try (Data(raw) as NSData).decompressed(using: .zlib) as Data
            }
            guard payload.count == usize, CRC32.checksum(payload) == crc else { throw MikanHubError.io("crc mismatch for \(String(decoding: nameBytes, as: UTF8.self))") }
            out.append(TestZipEntry(nameBytes: nameBytes, method: method, flags: flags, crc: crc, data: payload, externalAttributes: ext))
            p += 46 + nlen + elen + clen
        }
        return out
    }
}

final class FolderArchiverTests: XCTestCase {
    private var root: URL!
    private var tempRoot: URL!

    override func setUpWithError() throws {
        root = try makeTempDir("src")
        tempRoot = try makeTempDir("packtmp")
    }

    override func tearDownWithError() throws {
        // 恢复权限后再删，避免不可读测试残留
        if let enumerator = FileManager.default.enumerator(atPath: root.path) {
            for case let rel as String in enumerator {
                try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: root.appendingPathComponent(rel).path)
            }
        }
        try? FileManager.default.removeItem(at: root)
        try? FileManager.default.removeItem(at: tempRoot)
    }

    private func folder(_ name: String) throws -> URL {
        let u = root.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }

    private func packError(_ folder: URL, limits: FolderArchiverLimits = FolderArchiverLimits()) -> PackagingFailure? {
        do {
            _ = try FolderArchiver.pack(folder: folder, limits: limits, tempRoot: tempRoot)
            return nil
        } catch MikanHubError.packaging(let f) {
            return f
        } catch {
            XCTFail("unexpected error \(error)")
            return nil
        }
    }

    private func tempLeftovers() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: tempRoot.path).filter { $0.hasPrefix(FolderArchiver.tempPrefix) }
    }

    /// 回归：`FileManager.contentsOfDirectory` 在 macOS 上会凭名字静默跳过 `._*`，导致 AppleDouble 垃圾漏计。
    /// 原始列目录必须看到每一个 `._*` 条目（有没有同名正文文件、是文件还是目录都一样），并逐个计入「已忽略」。
    func testAppleDoubleEntriesAreListedAndCounted() throws {
        let f = try folder("appledouble")
        try write("real", to: f.appendingPathComponent("a.txt"))
        try write("junk", to: f.appendingPathComponent("._a.txt"))
        try write("junk", to: f.appendingPathComponent("._orphan"))
        try write("junk", to: f.appendingPathComponent("._资源/x"))

        let listed = try FolderArchiver.listDirectoryEntries(f)
        XCTAssertEqual(Set(listed), Set(["a.txt", "._a.txt", "._orphan", "._资源"]), "原始列目录不得漏掉任何 `._*` 条目")

        let archive = try FolderArchiver.pack(folder: f, tempRoot: tempRoot)
        defer { archive.cleanup() }
        XCTAssertEqual(archive.fileCount, 1)
        XCTAssertEqual(archive.ignoredCount, 3, "三个 `._*` 条目各计一次，`._资源` 目录整体计一次、不再深入")
        let names = try TestZipReader.read(archive.zipURL).map(\.name)
        XCTAssertEqual(Set(names), Set(["appledouble/", "appledouble/a.txt"]))
    }

    func testPacksFolderWithStructureAndFiltersJunk() throws {
        let f = try folder("旅行 2026")
        try write(String(repeating: "橘子很好吃。", count: 200), to: f.appendingPathComponent("说明.txt"))
        try write("binary-ish", to: f.appendingPathComponent("照片/海边 1.jpg"))
        try FileManager.default.createDirectory(at: f.appendingPathComponent("空目录"), withIntermediateDirectories: true)
        try write("junk", to: f.appendingPathComponent(".DS_Store"))
        try write("junk", to: f.appendingPathComponent("照片/._海边 1.jpg"))
        try write("junk", to: f.appendingPathComponent("__MACOSX/x"))
        try write("junk", to: f.appendingPathComponent("Thumbs.db"))
        try write("hidden but real", to: f.appendingPathComponent(".notes"))

        let archive = try FolderArchiver.pack(folder: f, tempRoot: tempRoot)
        defer { archive.cleanup() }
        XCTAssertEqual(archive.filename, "旅行 2026.zip")
        XCTAssertEqual(archive.fileCount, 3)
        XCTAssertEqual(archive.ignoredCount, 4, ".DS_Store / ._* / __MACOSX / Thumbs.db 被过滤并计数")
        XCTAssertLessThanOrEqual(archive.archiveBytes, DropClient.maxFileBytes)

        let entries = try TestZipReader.read(archive.zipURL)
        let names = entries.map(\.name)
        XCTAssertEqual(Set(names), Set(["旅行 2026/", "旅行 2026/.notes", "旅行 2026/照片/", "旅行 2026/照片/海边 1.jpg", "旅行 2026/空目录/", "旅行 2026/说明.txt"].filter { $0 != "旅行 2026/照片/" }))
        XCTAssertTrue(entries.allSatisfy { $0.flags & 0x0800 != 0 }, "文件名标记为 UTF-8")
        XCTAssertTrue(entries.allSatisfy { ZipPathValidator.isSafe($0.name) })
        let txt = try XCTUnwrap(entries.first { $0.name.hasSuffix("说明.txt") })
        XCTAssertEqual(txt.method, 8, "可压缩内容使用 Deflate")
        XCTAssertEqual(String(data: txt.data, encoding: .utf8), String(repeating: "橘子很好吃。", count: 200))
        XCTAssertFalse(names.contains { $0.contains("DS_Store") || $0.contains("__MACOSX") || $0.contains("Thumbs") || $0.contains("/._") })

        archive.cleanup()
        XCTAssertTrue(try tempLeftovers().isEmpty, "cleanup 删除临时包")
    }

    func testArchiveIsAcceptedBySystemUnzipAndDitto() throws {
        #if os(macOS)
        let f = try folder("系统校验")
        try write(String(repeating: "abc", count: 5000), to: f.appendingPathComponent("a.txt"))
        try write("中文内容", to: f.appendingPathComponent("子目录/中文.txt"))
        let archive = try FolderArchiver.pack(folder: f, tempRoot: tempRoot)
        defer { archive.cleanup() }

        if FileManager.default.isExecutableFile(atPath: "/usr/bin/unzip") {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
            p.arguments = ["-tq", archive.zipURL.path]
            p.standardOutput = FileHandle.nullDevice
            try p.run()
            p.waitUntilExit()
            XCTAssertEqual(p.terminationStatus, 0, "unzip -t 校验通过")
        }
        let out = try makeTempDir("ditto")
        defer { try? FileManager.default.removeItem(at: out) }
        let d = Process()
        d.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        d.arguments = ["-x", "-k", archive.zipURL.path, out.path]
        try d.run()
        d.waitUntilExit()
        XCTAssertEqual(d.terminationStatus, 0)
        XCTAssertEqual(try String(contentsOf: out.appendingPathComponent("系统校验/a.txt"), encoding: .utf8), String(repeating: "abc", count: 5000))
        XCTAssertEqual(try String(contentsOf: out.appendingPathComponent("系统校验/子目录/中文.txt"), encoding: .utf8), "中文内容")
        #else
        throw XCTSkip("仅 macOS")
        #endif
    }

    func testEntryNamesAreNFC() throws {
        let f = try folder("nfc")
        try write("x", to: f.appendingPathComponent("cafe\u{301}.txt"))
        let archive = try FolderArchiver.pack(folder: f, tempRoot: tempRoot)
        defer { archive.cleanup() }
        let names = try TestZipReader.read(archive.zipURL).map(\.nameBytes)
        XCTAssertTrue(names.contains(Array("nfc/caf\u{e9}.txt".utf8)))
    }

    func testEmptyAndJunkOnlyFoldersAreRejected() throws {
        XCTAssertEqual(packError(try folder("空")), .emptyFolder("空"))
        let junk = try folder("junk")
        try write("x", to: junk.appendingPathComponent(".DS_Store"))
        try FileManager.default.createDirectory(at: junk.appendingPathComponent("sub"), withIntermediateDirectories: true)
        XCTAssertEqual(packError(junk), .emptyFolder("junk"))
        let file = root.appendingPathComponent("plain.txt")
        try write("x", to: file)
        XCTAssertEqual(packError(file), .notADirectory("plain.txt"))
        XCTAssertTrue(try tempLeftovers().isEmpty)
    }

    func testSymlinkEscapeAndInternalSymlinkAreBlocked() throws {
        let outside = root.appendingPathComponent("secret.txt")
        try write("top secret", to: outside)
        let f = try folder("links")
        try write("ok", to: f.appendingPathComponent("a.txt"))
        try FileManager.default.createSymbolicLink(at: f.appendingPathComponent("escape.txt"), withDestinationURL: outside)
        guard case .symlinkEscape? = packError(f) else { return XCTFail("指向外部的符号链接必须硬拒") }

        try FileManager.default.removeItem(at: f.appendingPathComponent("escape.txt"))
        try FileManager.default.createSymbolicLink(atPath: f.appendingPathComponent("inner").path, withDestinationPath: "a.txt")
        guard case .symlinkNotAllowed? = packError(f) else { return XCTFail("内部符号链接也明确阻断，不静默跟随或跳过") }

        try FileManager.default.removeItem(at: f.appendingPathComponent("inner"))
        try FileManager.default.createSymbolicLink(at: f.appendingPathComponent("up"), withDestinationURL: root)
        guard case .symlinkEscape? = packError(f) else { return XCTFail("指向上级目录的链接属于逃逸") }
        XCTAssertTrue(try tempLeftovers().isEmpty)
    }

    func testSelectedFolderThatIsASymlinkIsRejected() throws {
        let real = try folder("real")
        try write("x", to: real.appendingPathComponent("a.txt"))
        let link = root.appendingPathComponent("alias")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        XCTAssertEqual(packError(link), .rootIsSymlink("alias"), "选中的文件夹本身是符号链接时直接拒绝，不跟随")
        XCTAssertThrowsError(try SafeFileReader(root: link, display: "alias"))
        XCTAssertTrue(try tempLeftovers().isEmpty)
    }

    // MARK: 文件描述符级防逃逸（扫描后被篡改）

    private func identity(_ url: URL) throws -> (Int64, UInt64, Int64) {
        let a = try FileManager.default.attributesOfItem(atPath: url.path)
        return ((a[.systemNumber] as? NSNumber)?.int64Value ?? -1, (a[.systemFileNumber] as? NSNumber)?.uint64Value ?? 0, (a[.size] as? NSNumber)?.int64Value ?? -1)
    }

    func testSafeReaderReadsExactlyTheScannedFile() throws {
        let f = try folder("safe")
        let file = f.appendingPathComponent("子目录/a.txt")
        try write("hello", to: file)
        let (dev, ino, size) = try identity(file)
        let reader = try SafeFileReader(root: f, display: "safe")
        XCTAssertEqual(try reader.readFile(components: ["子目录", "a.txt"], expectedDevice: dev, expectedInode: ino, expectedSize: size, display: "safe/子目录/a.txt"), Data("hello".utf8))
    }

    func testSafeReaderRejectsReplacedOrGrownFiles() throws {
        let f = try folder("swap")
        let file = f.appendingPathComponent("a.txt")
        try write("hello", to: file)
        let (dev, ino, size) = try identity(file)
        let reader = try SafeFileReader(root: f, display: "swap")

        try FileManager.default.removeItem(at: file)
        try write("HELLO", to: file) // 同名同大小但已是另一个文件（inode 不同）
        XCTAssertThrowsError(try reader.readFile(components: ["a.txt"], expectedDevice: dev, expectedInode: ino, expectedSize: size, display: "swap/a.txt")) { error in
            XCTAssertEqual(error as? MikanHubError, .packaging(.changedDuringPacking("swap/a.txt")))
        }

        let (dev2, ino2, size2) = try identity(file)
        let h = try FileHandle(forWritingTo: file)
        try h.seekToEnd()
        try h.write(contentsOf: Data(" more".utf8))
        try h.close()
        XCTAssertThrowsError(try reader.readFile(components: ["a.txt"], expectedDevice: dev2, expectedInode: ino2, expectedSize: size2, display: "swap/a.txt")) { error in
            XCTAssertEqual(error as? MikanHubError, .packaging(.changedDuringPacking("swap/a.txt")), "扫描后被追加内容同样阻断")
        }
    }

    func testSafeReaderRefusesSymlinkSwappedIntoPathAfterScan() throws {
        let outside = try folder("outside")
        try write("top secret", to: outside.appendingPathComponent("a.txt"))
        let f = try folder("victim")
        let sub = f.appendingPathComponent("sub")
        try write("fine", to: sub.appendingPathComponent("a.txt"))
        let (dev, ino, size) = try identity(sub.appendingPathComponent("a.txt"))
        let reader = try SafeFileReader(root: f, display: "victim")

        // 扫描之后把中间目录换成指向外部的符号链接
        try FileManager.default.removeItem(at: sub)
        try FileManager.default.createSymbolicLink(at: sub, withDestinationURL: outside)
        XCTAssertThrowsError(try reader.readFile(components: ["sub", "a.txt"], expectedDevice: dev, expectedInode: ino, expectedSize: size, display: "victim/sub/a.txt")) { error in
            XCTAssertEqual(error as? MikanHubError, .packaging(.symlinkNotAllowed("victim/sub/a.txt")), "逐级 O_NOFOLLOW：绝不读到文件夹外的内容")
        }

        // 最后一级换成符号链接同样拒绝
        try FileManager.default.removeItem(at: sub)
        try FileManager.default.createDirectory(at: sub, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: sub.appendingPathComponent("a.txt"), withDestinationURL: outside.appendingPathComponent("a.txt"))
        XCTAssertThrowsError(try reader.readFile(components: ["sub", "a.txt"], expectedDevice: dev, expectedInode: ino, expectedSize: size, display: "victim/sub/a.txt"))
    }

    func testZipSlipNamesAreRejected() throws {
        let f = try folder("slip")
        try write("x", to: f.appendingPathComponent("..\\..\\evil.txt"))
        XCTAssertEqual(packError(f), .unsafeEntryName("slip/..\\..\\evil.txt"))

        XCTAssertFalse(ZipPathValidator.isSafe("../evil"))
        XCTAssertFalse(ZipPathValidator.isSafe("a/../../evil"))
        XCTAssertFalse(ZipPathValidator.isSafe("/etc/passwd"))
        XCTAssertFalse(ZipPathValidator.isSafe("a\\b"))
        XCTAssertFalse(ZipPathValidator.isSafe("C:/x"))
        XCTAssertFalse(ZipPathValidator.isSafe("a//b"))
        XCTAssertFalse(ZipPathValidator.isSafe("a/./b"))
        XCTAssertFalse(ZipPathValidator.isSafe("a\u{1}b"))
        XCTAssertFalse(ZipPathValidator.isSafe(""))
        XCTAssertTrue(ZipPathValidator.isSafe("家/照片/a.jpg"))
        XCTAssertTrue(ZipPathValidator.isSafe("dir/"))
        XCTAssertTrue(ZipPathValidator.isSafe("a..b/c"))
    }

    func testSizeCountDepthAndArchiveLimits() throws {
        let big = try folder("big")
        try write(String(repeating: "x", count: 11), to: big.appendingPathComponent("a.txt"))
        XCTAssertEqual(packError(big, limits: FolderArchiverLimits(maxTotalBytes: 10)), .tooLarge(limitBytes: 10, actualBytes: 11))

        let many = try folder("many")
        for i in 0..<3 { try write("\(i)", to: many.appendingPathComponent("f\(i).txt")) }
        XCTAssertEqual(packError(many, limits: FolderArchiverLimits(maxFileCount: 2)), .tooManyFiles(limit: 2))

        let deep = try folder("deep")
        try write("x", to: deep.appendingPathComponent("1/2/3/4/a.txt"))
        XCTAssertEqual(packError(deep, limits: FolderArchiverLimits(maxDepth: 2)), .tooDeep(limit: 2))

        let tight = try folder("tight")
        try write("abcdefghij", to: tight.appendingPathComponent("a.txt"))
        guard case .archiveTooLarge? = packError(tight, limits: FolderArchiverLimits(maxArchiveBytes: 60)) else {
            return XCTFail("压缩包超过上限必须阻断")
        }
        XCTAssertTrue(try tempLeftovers().isEmpty, "所有失败路径都清理临时包")
    }

    func testDefaultLimitsAreFiftyMegabytes() {
        let l = FolderArchiverLimits()
        XCTAssertEqual(l.maxTotalBytes, 50 * 1024 * 1024)
        XCTAssertEqual(l.maxArchiveBytes, 50 * 1024 * 1024)
        XCTAssertEqual(l.maxFileCount, 1000)
    }

    func testUnreadableFileFailsExplicitly() throws {
        guard getuid() != 0 else { throw XCTSkip("root 可读任何文件，跳过") }
        let f = try folder("perm")
        try write("ok", to: f.appendingPathComponent("ok.txt"))
        let locked = f.appendingPathComponent("锁住.txt")
        try write("nope", to: locked)
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: locked.path)
        XCTAssertEqual(packError(f), .unreadable(["perm/锁住.txt"]))

        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: locked.path)
        let lockedDir = f.appendingPathComponent("私密")
        try write("x", to: lockedDir.appendingPathComponent("b.txt"))
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: lockedDir.path)
        XCTAssertEqual(packError(f), .unreadable(["perm/私密"]), "子目录不可读同样阻断，绝不漏文件")
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: lockedDir.path)
        XCTAssertTrue(try tempLeftovers().isEmpty)
    }

    func testSpecialFilesAreRejected() throws {
        let f = try folder("fifo")
        try write("x", to: f.appendingPathComponent("a.txt"))
        let fifo = f.appendingPathComponent("pipe")
        guard mkfifo(fifo.path, 0o644) == 0 else { throw XCTSkip("无法创建 FIFO") }
        XCTAssertEqual(packError(f), .unsupportedFileType("fifo/pipe"))
    }

    func testPurgeStaleRemovesOnlyOldPackDirectories() throws {
        let old = tempRoot.appendingPathComponent(FolderArchiver.tempPrefix + "old")
        let fresh = tempRoot.appendingPathComponent(FolderArchiver.tempPrefix + "fresh")
        let other = tempRoot.appendingPathComponent("unrelated")
        for u in [old, fresh, other] { try FileManager.default.createDirectory(at: u, withIntermediateDirectories: true) }
        let longAgo = Date().addingTimeInterval(-7200)
        try FileManager.default.setAttributes([.modificationDate: longAgo], ofItemAtPath: old.path)
        try FileManager.default.setAttributes([.modificationDate: longAgo], ofItemAtPath: other.path)
        XCTAssertEqual(FolderArchiver.purgeStale(tempRoot: tempRoot), 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: fresh.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.path))
    }

    func testFailureMessagesAreActionable() {
        XCTAssertTrue(PackagingFailure.tooLarge(limitBytes: 50 * 1024 * 1024, actualBytes: 60 * 1024 * 1024).message.contains("50.0 MB"))
        XCTAssertTrue(PackagingFailure.unreadable(["a", "b", "c", "d", "e", "f"]).message.contains("等 6 项"))
        XCTAssertTrue(PackagingFailure.symlinkEscape("x/y").message.contains("外部"))
    }
}
