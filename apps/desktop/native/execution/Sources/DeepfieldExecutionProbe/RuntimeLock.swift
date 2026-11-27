import ArgumentParser
import Darwin
import Foundation

/// Stable sibling inode survives runtime replacement and coordinates orphaned
/// helpers with a restarted app. Never unlink this file while the app is live.
final class ExecutionRuntimeLock {
    private var descriptor: Int32

    init(runtimeRoot: URL, shared: Bool = false, slotID: String? = nil) throws {
        if let slotID, !["slot-0", "slot-1", "slot-2"].contains(slotID) { throw ValidationError("execution_invalid_slot") }
        let name = slotID.map { ".execution-\($0).lock" } ?? ".execution-runtime.lock"
        let path = runtimeRoot.deletingLastPathComponent().appendingPathComponent(name).path
        descriptor = Darwin.open(path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else { throw ValidationError("runtime lock open failed: \(String(cString: strerror(errno)))") }
        guard flock(descriptor, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB) == 0 else {
            let reason = errno
            Darwin.close(descriptor)
            descriptor = -1
            if reason == EWOULDBLOCK || reason == EAGAIN { throw ValidationError("execution_runtime_busy") }
            throw ValidationError("runtime lock failed: \(String(cString: strerror(reason)))")
        }
    }

    func unlock() {
        if descriptor >= 0 { Darwin.close(descriptor); descriptor = -1 }
    }
    deinit { unlock() }
}
