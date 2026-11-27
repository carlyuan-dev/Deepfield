import ArgumentParser
import Foundation
import Darwin

/// The caller holds the global template read lock and this slot's exclusive
/// lock for its complete lifetime. Each store has independent writable inodes.
final class RuntimeSlot {
    let store: URL
    private let owner: URL
    private let runID: String
    private let generation: String
    private let bootID: String
    private let pool: URL
    private let workspaceGroupRoot: URL?
    private let reservationBytes: UInt64

    private static func currentBootID() throws -> String {
        var size = 0
        guard sysctlbyname("kern.bootsessionuuid", nil, &size, nil, 0) == 0, size > 1, size < 128 else {
            throw ValidationError("execution_boot_identity_unavailable")
        }
        var data = [CChar](repeating: 0, count: size)
        guard sysctlbyname("kern.bootsessionuuid", &data, &size, nil, 0) == 0 else {
            throw ValidationError("execution_boot_identity_unavailable")
        }
        let value = String(cString: data)
        guard UUID(uuidString: value) != nil else { throw ValidationError("execution_boot_identity_unavailable") }
        return value
    }

    init(template: URL, slotID: String, runID: String, generation: String, workspaceGroupRoot: URL? = nil, rootDiskBytes: UInt64 = 2 * 1024 * 1024 * 1024) throws {
        self.runID = runID; self.generation = generation
        bootID = try Self.currentBootID()
        self.workspaceGroupRoot = workspaceGroupRoot?.resolvingSymlinksInPath()
        pool = template.deletingLastPathComponent().appendingPathComponent("execution-slots")
        // Root disk, initfs disk and immutable image-copy/unpack headroom.
        reservationBytes = rootDiskBytes + 512 * 1024 * 1024 + 2 * (try RuntimeCapacity.allocated(template.appendingPathComponent("content")))
        let fm = FileManager.default
        let directory = pool.appendingPathComponent(slotID)
        store = directory.appendingPathComponent("store")
        owner = directory.appendingPathComponent("owner.json")
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try RuntimeCapacity.withLock(pool) {
            if fm.fileExists(atPath: owner.path) {
                guard let previous = try JSONSerialization.jsonObject(with: boundedFile(owner.path, limit: 16 * 1024)) as? [String: Any] else { throw ValidationError("execution_runtime_blocked") }
                let previousBoot = previous["bootId"] as? String
                let rebooted = previousBoot.flatMap { UUID(uuidString: $0) } != nil && previousBoot != bootID
                guard previous["state"] as? String == "stopped" || rebooted else { throw ValidationError("execution_runtime_blocked") }
            }
            try Prepare().verifyInstalled(template)
            do { try RuntimeCapacity.admit(pool: pool, slot: directory, reservation: reservationBytes, workspace: self.workspaceGroupRoot, bootID: bootID) }
            catch RuntimeCapacityError.insufficientSpace { throw ValidationError("execution_space_insufficient") }
            // Persist before yielding the lock, so sibling startups cannot spend
            // the same free space. No VM exists until the initializer returns.
            try record("preparing")
        }
        do {
            // Only immutable image inputs are copied, never legacy VM scratch.
            if fm.fileExists(atPath: store.path) { try fm.removeItem(at: store) }
            try fm.createDirectory(at: store, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            try fm.copyItem(at: template.appendingPathComponent("content"), to: store.appendingPathComponent("content"))
            try fm.copyItem(at: template.appendingPathComponent("state.json"), to: store.appendingPathComponent("state.json"))
            try Prepare().verifyInstalled(store)
            try RuntimeCapacity.withLock(pool) { try record("running") }
        } catch {
            // Startup preparation failed before any VM could exist.
            try RuntimeCapacity.withLock(pool) { try record("stopped") }
            throw error
        }
    }

    private func record(_ state: String) throws {
        var value: [String: Any] = ["version": 1, "runId": runID, "generation": generation, "bootId": bootID, "state": state, "reservationBytes": reservationBytes]
        if let workspaceGroupRoot { value["workspaceGroupRoot"] = workspaceGroupRoot.path }
        let data = try JSONSerialization.data(withJSONObject: value)
        try data.write(to: owner, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: owner.path)
        let handle = try FileHandle(forWritingTo: owner)
        defer { try? handle.close() }
        try handle.synchronize()
        let directory = Darwin.open(owner.deletingLastPathComponent().path, O_RDONLY | O_DIRECTORY)
        guard directory >= 0 else { throw ValidationError("execution_slot_sync_failed") }
        defer { Darwin.close(directory) }
        guard fsync(directory) == 0 else { throw ValidationError("execution_slot_sync_failed") }
    }

    func markStopped() throws { try RuntimeCapacity.withLock(pool) { try record("stopped") } }
}
