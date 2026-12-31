import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// 文件描述符级别的受限读取：从已打开的根目录 fd 出发，逐级 `openat(O_NOFOLLOW)`，
/// 任何一级在扫描之后被换成符号链接都会以 ELOOP 失败；打开后用 `fstat` 核对文件类型、设备号与 inode
/// 与扫描时一致，再按扫描时的大小限量读取（多读 1 字节用于发现文件被追加）。
/// 这样即使扫描与读取之间目录被篡改，也绝不会读到文件夹外面的内容。
final class SafeFileReader {
    private let rootFd: Int32

    /// 根目录本身必须是真实目录（不是符号链接）。
    init(root: URL, display: String) throws {
        let fd = root.withUnsafeFileSystemRepresentation { p -> Int32 in
            guard let p = p else { return -1 }
            return open(p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard fd >= 0 else {
            let e = errno
            if e == ELOOP { throw MikanHubError.packaging(.rootIsSymlink(display)) }
            if e == ENOTDIR { throw MikanHubError.packaging(.notADirectory(display)) }
            throw MikanHubError.packaging(.unreadable([display]))
        }
        rootFd = fd
    }

    deinit {
        SafeFileReader.closeFd(rootFd)
    }

    private static func closeFd(_ fd: Int32) {
        #if canImport(Darwin)
        _ = Darwin.close(fd)
        #else
        _ = Glibc.close(fd)
        #endif
    }

    private static func readFd(_ fd: Int32, _ buffer: UnsafeMutableRawPointer, _ count: Int) -> Int {
        #if canImport(Darwin)
        return Darwin.read(fd, buffer, count)
        #else
        return Glibc.read(fd, buffer, count)
        #endif
    }

    /// 打开失败时用 `fstatat(AT_SYMLINK_NOFOLLOW)` 判断这一级是不是被换成了符号链接
    /// （`O_DIRECTORY | O_NOFOLLOW` 遇到符号链接时可能报 ENOTDIR 而不是 ELOOP）。
    private static func failure(_ code: Int32, parentFd: Int32, name: String, display: String) -> MikanHubError {
        var st = stat()
        if fstatat(parentFd, name, &st, AT_SYMLINK_NOFOLLOW) == 0, (Int(st.st_mode) & Int(S_IFMT)) == Int(S_IFLNK) {
            return .packaging(.symlinkNotAllowed(display))
        }
        return failure(code, display: display)
    }

    private static func failure(_ code: Int32, display: String) -> MikanHubError {
        switch code {
        case ELOOP:
            return .packaging(.symlinkNotAllowed(display))
        case EACCES, EPERM:
            return .packaging(.unreadable([display]))
        default:
            return .packaging(.changedDuringPacking(display))
        }
    }

    /// `components`：相对根目录的原始（磁盘上的）路径段。
    func readFile(components: [String], expectedDevice: Int64, expectedInode: UInt64, expectedSize: Int64, display: String) throws -> Data {
        guard let last = components.last else { throw MikanHubError.packaging(.unsafeEntryName(display)) }
        var dirFd = rootFd
        var opened: [Int32] = []
        defer { opened.forEach { SafeFileReader.closeFd($0) } }
        for comp in components.dropLast() {
            let fd = openat(dirFd, comp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { throw SafeFileReader.failure(errno, parentFd: dirFd, name: comp, display: display) }
            opened.append(fd)
            dirFd = fd
        }
        // O_NONBLOCK：万一被换成 FIFO 也不会卡住，随后 fstat 会拒绝
        let fd = openat(dirFd, last, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else { throw SafeFileReader.failure(errno, parentFd: dirFd, name: last, display: display) }
        defer { SafeFileReader.closeFd(fd) }

        var st = stat()
        guard fstat(fd, &st) == 0 else { throw MikanHubError.packaging(.unreadable([display])) }
        guard (Int(st.st_mode) & Int(S_IFMT)) == Int(S_IFREG) else {
            throw MikanHubError.packaging(.unsupportedFileType(display))
        }
        guard Int64(st.st_dev) == expectedDevice, UInt64(st.st_ino) == expectedInode, Int64(st.st_size) == expectedSize else {
            throw MikanHubError.packaging(.changedDuringPacking(display))
        }

        let limit = expectedSize + 1
        var data = Data()
        data.reserveCapacity(Int(expectedSize))
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        var total: Int64 = 0
        while total < limit {
            let want = Int(min(Int64(buffer.count), limit - total))
            let n = buffer.withUnsafeMutableBytes { raw -> Int in
                SafeFileReader.readFd(fd, raw.baseAddress!, want)
            }
            if n < 0 {
                if errno == EINTR || errno == EAGAIN { continue }
                throw MikanHubError.packaging(.unreadable([display]))
            }
            if n == 0 { break }
            data.append(contentsOf: buffer[0..<n])
            total += Int64(n)
        }
        guard total == expectedSize else { throw MikanHubError.packaging(.changedDuringPacking(display)) }
        return data
    }
}
