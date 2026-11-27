import Foundation
import Darwin

enum RuntimeCapacityError: Error {
    case invalidState, insufficientSpace, lockFailed, changingStorage
}

/// Slot owners are durable reservations shared by all processes using this pool.
/// Only mutable VM disks and host-private work data reduce their outstanding
/// reservation. Immutable image copies may share APFS blocks and are not deducted.
enum RuntimeCapacity {
    static let floor: UInt64 = 1024 * 1024 * 1024
    static let workspaceLimit: UInt64 = 2 * 1024 * 1024 * 1024

    static func withLock<T>(_ pool: URL, _ body: () throws -> T) throws -> T {
        let path = pool.appendingPathComponent(".capacity.lock").path
        let fd = Darwin.open(path, O_RDWR | O_CREAT | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw RuntimeCapacityError.lockFailed }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1,
              flock(fd, LOCK_EX) == 0 else { throw RuntimeCapacityError.lockFailed }
        defer { flock(fd, LOCK_UN) }
        return try body()
    }

    static func allocated(_ root: URL) throws -> UInt64 {
        // Host publication does not take the native slot lock. Retry a changing
        // namespace as one sample, never omit missing entries from a subtotal.
        for attempt in 0..<8 {
            do { return try allocationSample(root) }
            catch RuntimeCapacityError.changingStorage {
                if attempt == 7 { throw RuntimeCapacityError.changingStorage }
                usleep(10_000)
            }
        }
        throw RuntimeCapacityError.changingStorage
    }

    private static func allocationSample(_ root: URL) throws -> UInt64 {
        let fm = FileManager.default
        var rootInfo = stat()
        if lstat(root.path, &rootInfo) != 0 {
            if errno == ENOENT { return 0 }
            throw RuntimeCapacityError.invalidState
        }
        guard (rootInfo.st_mode & S_IFMT) == S_IFDIR else { throw RuntimeCapacityError.invalidState }
        var sampled: [(String, stat)] = [(root.path, rootInfo)]
        var total: UInt64 = 0
        var failure: Error?
        guard let iterator = fm.enumerator(at: root, includingPropertiesForKeys: nil, errorHandler: { _, error in failure = error; return false }) else {
            throw RuntimeCapacityError.invalidState
        }
        for case let path as URL in iterator {
            var info = stat()
            guard sampled.count <= 200_000 else { throw RuntimeCapacityError.invalidState }
            if lstat(path.path, &info) != 0 {
                if errno == ENOENT { throw RuntimeCapacityError.changingStorage }
                throw RuntimeCapacityError.invalidState
            }
            guard info.st_blocks >= 0,
                  (info.st_mode & S_IFMT) == S_IFREG || (info.st_mode & S_IFMT) == S_IFDIR || (info.st_mode & S_IFMT) == S_IFLNK else { throw RuntimeCapacityError.invalidState }
            sampled.append((path.path, info))
            if (info.st_mode & S_IFMT) == S_IFLNK { iterator.skipDescendants() }
            if (info.st_mode & S_IFMT) != S_IFDIR {
                guard (info.st_mode & S_IFMT) == S_IFLNK || info.st_nlink == 1 else { throw RuntimeCapacityError.invalidState }
                let bytes = UInt64(info.st_blocks) * 512
                guard bytes <= UInt64.max - total else { throw RuntimeCapacityError.invalidState }
                total += bytes
            }
        }
        if let failure {
            if (failure as NSError).code == NSFileReadNoSuchFileError { throw RuntimeCapacityError.changingStorage }
            throw failure
        }
        for (path, before) in sampled {
            var after = stat()
            if lstat(path, &after) != 0 {
                if errno == ENOENT { throw RuntimeCapacityError.changingStorage }
                throw RuntimeCapacityError.invalidState
            }
            guard before.st_dev == after.st_dev, before.st_ino == after.st_ino,
                  before.st_mode == after.st_mode, before.st_blocks == after.st_blocks,
                  before.st_nlink == after.st_nlink, before.st_size == after.st_size,
                  before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec,
                  before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec else { throw RuntimeCapacityError.changingStorage }
        }
        return total
    }

    static func mutableDisks(_ store: URL) throws -> UInt64 {
        var total = try allocated(store.appendingPathComponent("containers"))
        let initfs = store.appendingPathComponent("initfs.ext4")
        var info = stat()
        if lstat(initfs.path, &info) == 0 {
            guard (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1, info.st_blocks >= 0 else { throw RuntimeCapacityError.invalidState }
            total += UInt64(info.st_blocks) * 512
        } else if errno != ENOENT { throw RuntimeCapacityError.invalidState }
        return total
    }

    /// Must be called under the pool capacity lock, before recording the new owner.
    private static func reservations(pool: URL, slot: URL, reservation: UInt64, workspace: URL?, bootID: String) throws -> [(URL, UInt64)] {
        let fm = FileManager.default
        var outstanding = reservation
        var workspaces = Set<String>()
        if let workspace { workspaces.insert(workspace.path) }
        for name in ["slot-0", "slot-1", "slot-2"] {
            let directory = pool.appendingPathComponent(name)
            if directory == slot { continue }
            let path = directory.appendingPathComponent("owner.json")
            guard fm.fileExists(atPath: path.path) else { continue }
            let fd = Darwin.open(path.path, O_RDONLY | O_NOFOLLOW)
            guard fd >= 0 else { throw RuntimeCapacityError.invalidState }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            let data = try handle.read(upToCount: 16 * 1024 + 1) ?? Data()
            guard data.count <= 16 * 1024, let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw RuntimeCapacityError.invalidState }
            if value["state"] as? String == "stopped" { continue }
            if let previousBoot = value["bootId"] as? String, UUID(uuidString: previousBoot) != nil, previousBoot != bootID { continue }
            let bytes = (value["reservationBytes"] as? NSNumber)?.uint64Value ?? (2 * 1024 * 1024 * 1024)
            guard bytes > 0, bytes <= 16 * 1024 * 1024 * 1024 else { throw RuntimeCapacityError.invalidState }
            let used = try mutableDisks(directory.appendingPathComponent("store"))
            outstanding += bytes > used ? bytes - used : 0
            if let group = value["workspaceGroupRoot"] as? String { workspaces.insert(group) }
        }
        var volumes: [(URL, UInt64)] = [(pool, outstanding)]
        for path in workspaces {
            let root = URL(fileURLWithPath: path)
            guard root.path == root.resolvingSymlinksInPath().path else { throw RuntimeCapacityError.invalidState }
            let used = try allocated(root)
            volumes.append((root, workspaceLimit > used ? workspaceLimit - used : 0))
        }
        return volumes
    }

    static func outstanding(pool: URL, slot: URL, reservation: UInt64, workspace: URL?, bootID: String) throws -> UInt64 {
        try reservations(pool: pool, slot: slot, reservation: reservation, workspace: workspace, bootID: bootID).reduce(0) { $0 + $1.1 }
    }

    static func admit(pool: URL, slot: URL, reservation: UInt64, workspace: URL?, bootID: String) throws {
        var totals: [UInt64: (URL, UInt64)] = [:]
        for (path, bytes) in try reservations(pool: pool, slot: slot, reservation: reservation, workspace: workspace, bootID: bootID) {
            var info = stat()
            guard lstat(path.path, &info) == 0 else { throw RuntimeCapacityError.invalidState }
            let device = UInt64(UInt32(bitPattern: info.st_dev))
            let existing = totals[device]
            totals[device] = (existing?.0 ?? path, (existing?.1 ?? 0) + bytes)
        }
        // A separately mounted workspace cannot borrow the runtime volume's
        // free space; each affected volume keeps its own remaining reservation.
        for (_, (path, outstanding)) in totals {
            let attributes = try FileManager.default.attributesOfFileSystem(forPath: path.path)
            guard let free = (attributes[.systemFreeSize] as? NSNumber)?.uint64Value,
                  free >= outstanding + floor else { throw RuntimeCapacityError.insufficientSpace }
        }
    }
}
