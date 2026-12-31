import Foundation

public enum CRC32 {
    private static let table: [UInt32] = (0..<256).map { i -> UInt32 in
        var c = UInt32(i)
        for _ in 0..<8 {
            c = (c & 1) != 0 ? (0xEDB8_8320 ^ (c >> 1)) : (c >> 1)
        }
        return c
    }

    public static func checksum(_ data: Data, seed: UInt32 = 0) -> UInt32 {
        var crc = ~seed
        data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
            for b in buf {
                crc = table[Int((crc ^ UInt32(b)) & 0xFF)] ^ (crc >> 8)
            }
        }
        return ~crc
    }
}

/// ZIP 条目路径安全校验（防 ZIP Slip）：只允许相对路径、正斜杠分段，不允许空段、`.`、`..`、反斜杠、盘符、控制字符。
public enum ZipPathValidator {
    public static func isSafe(_ entryName: String) -> Bool {
        guard !entryName.isEmpty, entryName.utf8.count <= 1024 else { return false }
        if entryName.hasPrefix("/") || entryName.contains("\\") { return false }
        if entryName.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) { return false }
        var name = entryName
        if name.hasSuffix("/") { name.removeLast() }
        let segments = name.split(separator: "/", omittingEmptySubsequences: false)
        for seg in segments {
            if seg.isEmpty || seg == "." || seg == ".." { return false }
        }
        // Windows 盘符（如 C:）
        if let first = segments.first, first.count == 2, first.last == ":" { return false }
        return true
    }
}

/// 极简 ZIP 写入器（PKWARE APPNOTE 2.0 子集）：UTF-8 文件名（通用标志位 11）、Deflate 或 Store、目录条目、Unix 权限。
/// 仅用于 ≤ 50 MB 的传书打包，不需要 ZIP64。
public final class ZipWriter {
    public enum Method: UInt16 {
        case store = 0
        case deflate = 8
    }

    private struct CentralRecord {
        let name: [UInt8]
        let method: UInt16
        let dosTime: UInt16
        let dosDate: UInt16
        let crc: UInt32
        let compressedSize: UInt32
        let uncompressedSize: UInt32
        let externalAttributes: UInt32
        let localHeaderOffset: UInt32
    }

    private let handle: FileHandle
    private var offset: UInt64 = 0
    private var records: [CentralRecord] = []
    private var finished = false
    private var closed = false
    public let preferDeflate: Bool
    public static let maxEntries = 65_000

    public init(url: URL, preferDeflate: Bool = true) throws {
        guard FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw MikanHubError.packaging(.writeFailed("无法创建临时压缩包"))
        }
        handle = try FileHandle(forWritingTo: url)
        self.preferDeflate = preferDeflate
    }

    deinit {
        closeHandle()
    }

    /// 失败时由调用方提前关闭（随后删除临时文件）。
    public func abort() {
        closeHandle()
        finished = true
    }

    private func closeHandle() {
        guard !closed else { return }
        closed = true
        try? handle.close()
    }

    public var bytesWritten: UInt64 { offset }

    public func addDirectory(_ name: String, modified: Date) throws {
        let entry = name.hasSuffix("/") ? name : name + "/"
        try addEntry(name: entry, payload: Data(), crc: 0, uncompressedSize: 0, method: .store, modified: modified, mode: 0o40755, msdosAttrs: 0x10)
    }

    public func addFile(_ name: String, data: Data, modified: Date, mode: UInt16 = 0o100644) throws {
        guard data.count < Int(UInt32.max) else { throw MikanHubError.packaging(.writeFailed("单个文件过大")) }
        let crc = CRC32.checksum(data)
        var payload = data
        var method = Method.store
        if preferDeflate, data.count > 64, let deflated = ZipWriter.deflate(data), deflated.count < data.count {
            payload = deflated
            method = .deflate
        }
        try addEntry(name: name, payload: payload, crc: crc, uncompressedSize: UInt32(data.count), method: method, modified: modified, mode: mode, msdosAttrs: 0)
    }

    /// Foundation 的 `.zlib` 产出 RFC 1951 原始 Deflate 流（无 zlib 头尾），正是 ZIP method 8 所需；
    /// 写入前解压回比对 CRC，任何不一致都退回 Store，确保压缩包绝不损坏。
    static func deflate(_ data: Data) -> Data? {
        #if canImport(Darwin)
        guard let compressed = try? (data as NSData).compressed(using: .zlib) as Data else { return nil }
        guard let roundTrip = try? (compressed as NSData).decompressed(using: .zlib) as Data,
              roundTrip.count == data.count,
              CRC32.checksum(roundTrip) == CRC32.checksum(data)
        else { return nil }
        return compressed
        #else
        return nil
        #endif
    }

    private func addEntry(name: String, payload: Data, crc: UInt32, uncompressedSize: UInt32, method: Method, modified: Date, mode: UInt16, msdosAttrs: UInt32) throws {
        guard !finished else { throw MikanHubError.packaging(.writeFailed("压缩包已关闭")) }
        guard ZipPathValidator.isSafe(name) else { throw MikanHubError.packaging(.unsafeEntryName(name)) }
        guard records.count < ZipWriter.maxEntries else { throw MikanHubError.packaging(.writeFailed("条目过多")) }
        guard offset + UInt64(payload.count) < UInt64(UInt32.max) else { throw MikanHubError.packaging(.writeFailed("压缩包过大")) }
        let nameBytes = Array(name.utf8)
        let (dosTime, dosDate) = ZipWriter.dosDateTime(modified)
        let headerOffset = UInt32(offset)

        var h = Data()
        h.appendLE(UInt32(0x0403_4B50))
        h.appendLE(UInt16(20))            // version needed
        h.appendLE(UInt16(0x0800))        // UTF-8 names
        h.appendLE(method.rawValue)
        h.appendLE(dosTime)
        h.appendLE(dosDate)
        h.appendLE(crc)
        h.appendLE(UInt32(payload.count))
        h.appendLE(uncompressedSize)
        h.appendLE(UInt16(nameBytes.count))
        h.appendLE(UInt16(0))             // extra length
        h.append(contentsOf: nameBytes)
        try write(h)
        if !payload.isEmpty { try write(payload) }

        records.append(CentralRecord(
            name: nameBytes,
            method: method.rawValue,
            dosTime: dosTime,
            dosDate: dosDate,
            crc: crc,
            compressedSize: UInt32(payload.count),
            uncompressedSize: uncompressedSize,
            externalAttributes: (UInt32(mode) << 16) | msdosAttrs,
            localHeaderOffset: headerOffset
        ))
    }

    public func finish() throws {
        guard !finished else { return }
        let cdOffset = offset
        var cd = Data()
        for r in records {
            cd.appendLE(UInt32(0x0201_4B50))
            cd.appendLE(UInt16((3 << 8) | 20)) // made by: Unix, 2.0
            cd.appendLE(UInt16(20))
            cd.appendLE(UInt16(0x0800))
            cd.appendLE(r.method)
            cd.appendLE(r.dosTime)
            cd.appendLE(r.dosDate)
            cd.appendLE(r.crc)
            cd.appendLE(r.compressedSize)
            cd.appendLE(r.uncompressedSize)
            cd.appendLE(UInt16(r.name.count))
            cd.appendLE(UInt16(0)) // extra
            cd.appendLE(UInt16(0)) // comment
            cd.appendLE(UInt16(0)) // disk number
            cd.appendLE(UInt16(0)) // internal attrs
            cd.appendLE(r.externalAttributes)
            cd.appendLE(r.localHeaderOffset)
            cd.append(contentsOf: r.name)
        }
        try write(cd)
        var eocd = Data()
        eocd.appendLE(UInt32(0x0605_4B50))
        eocd.appendLE(UInt16(0))
        eocd.appendLE(UInt16(0))
        eocd.appendLE(UInt16(records.count))
        eocd.appendLE(UInt16(records.count))
        eocd.appendLE(UInt32(cd.count))
        eocd.appendLE(UInt32(cdOffset))
        eocd.appendLE(UInt16(0))
        try write(eocd)
        try handle.synchronize()
        closeHandle()
        finished = true
    }

    private func write(_ data: Data) throws {
        do {
            try handle.write(contentsOf: data)
        } catch {
            throw MikanHubError.packaging(.writeFailed(error.localizedDescription))
        }
        offset += UInt64(data.count)
    }

    static func dosDateTime(_ date: Date) -> (UInt16, UInt16) {
        let cal = Calendar(identifier: .gregorian)
        let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        // 逐项拆成显式类型的局部变量：多层 `??` 与位移混在一行会让类型检查器超时
        let year: Int = max(1980, min(2107, c.year ?? 1980))
        let month: Int = c.month ?? 1
        let dayOfMonth: Int = c.day ?? 1
        let hour: Int = c.hour ?? 0
        let minute: Int = c.minute ?? 0
        let second: Int = c.second ?? 0
        let timeBits: Int = (hour << 11) | (minute << 5) | (second / 2)
        let dateBits: Int = ((year - 1980) << 9) | (month << 5) | dayOfMonth
        let time: UInt16 = UInt16(truncatingIfNeeded: timeBits)
        let day: UInt16 = UInt16(truncatingIfNeeded: dateBits)
        return (time, day)
    }
}

extension Data {
    mutating func appendLE(_ v: UInt16) {
        append(UInt8(truncatingIfNeeded: v))
        append(UInt8(truncatingIfNeeded: v >> 8))
    }

    mutating func appendLE(_ v: UInt32) {
        append(UInt8(truncatingIfNeeded: v))
        append(UInt8(truncatingIfNeeded: v >> 8))
        append(UInt8(truncatingIfNeeded: v >> 16))
        append(UInt8(truncatingIfNeeded: v >> 24))
    }
}
