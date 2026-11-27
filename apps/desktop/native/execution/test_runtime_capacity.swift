import Foundation
import Darwin

@main struct CapacityChecks {
    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("capacity-check-" + UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        let boot = UUID().uuidString
        let group = root.appendingPathComponent("work")
        try fm.createDirectory(at: group, withIntermediateDirectories: false)
        let child = root.appendingPathComponent("slot-1")
        let containers = child.appendingPathComponent("store/containers")
        try fm.createDirectory(at: containers, withIntermediateDirectories: true)
        try Data(repeating: 42, count: 1024 * 1024).write(to: containers.appendingPathComponent("disk"))
        try Data(repeating: 43, count: 64 * 1024).write(to: group.appendingPathComponent("object"))
        let own: UInt64 = 512 * 1024 * 1024
        func record(_ state: String, _ previousBoot: String) throws {
            let row: [String: Any] = ["state": state, "bootId": previousBoot, "reservationBytes": own, "workspaceGroupRoot": group.path]
            try JSONSerialization.data(withJSONObject: row).write(to: child.appendingPathComponent("owner.json"))
        }
        func remaining() throws -> UInt64 {
            try RuntimeCapacity.withLock(root) {
                try RuntimeCapacity.outstanding(pool: root, slot: root.appendingPathComponent("slot-0"), reservation: own, workspace: group, bootID: boot)
            }
        }
        let host = RuntimeCapacity.workspaceLimit - (try RuntimeCapacity.allocated(group))
        let vm = own - (try RuntimeCapacity.mutableDisks(child.appendingPathComponent("store")))
        try record("preparing", boot)
        let remaining0 = try remaining()
        precondition(remaining0 == own + vm + host, "siblings must not reserve the same free space or double-charge shared host data")
        try record("unknown", boot)
        let remaining1 = try remaining()
        precondition(remaining1 == own + vm + host, "unknown stop must retain reservation")
        try record("stopped", boot)
        let remaining2 = try remaining()
        precondition(remaining2 == own + host, "trusted stopped releases outstanding reservation")
        try record("running", UUID().uuidString)
        let remaining3 = try remaining()
        precondition(remaining3 == own + host, "a different boot has no surviving VM writers")
        try fm.createSymbolicLink(at: group.appendingPathComponent("escape"), withDestinationURL: root)
        let withoutAliases = try RuntimeCapacity.allocated(group)
        try fm.createSymbolicLink(at: group.appendingPathComponent("file-alias"), withDestinationURL: containers.appendingPathComponent("disk"))
        let withAliases = try RuntimeCapacity.allocated(group)
        var info = stat(); precondition(lstat(group.appendingPathComponent("file-alias").path, &info) == 0)
        precondition(withAliases - withoutAliases == UInt64(info.st_blocks) * 512, "count link allocation only, never its external target or ancestor cycle")
        _ = try remaining()
        print("runtime capacity: reservation, consumption, unknown stop, reboot and no-follow link accounting checks passed")
    }
}
