import Foundation

enum WorkspaceWireError: Error { case invalidFrame }

enum WorkspaceWirePolicy {
    static let version = 2
    static let entries = 30000
    static let bytes = 256 * 1024 * 1024
    static let manifestBytes = 16 * 1024 * 1024
    static let transferBytes = ((bytes + 2) / 3) * 4 + 2 * manifestBytes + entries * 2048 + 8 * 1024 * 1024
    static let transferFrames = 4 * entries + (bytes + 65535) / 65536 + 32
}

/// Each direction is metered independently. Content cannot consume the normal
/// command-output allowance, and repeated checkpoints cannot evade per-transfer
/// limits or the bounded number of operations in a session.
final class WorkspaceFrameBudget {
    private let normalLimit: Int
    private var normalBytes = 0
    private var activeID: String?
    private var usedBytes = 0
    private var usedFrames = 0
    private var finished = Set<String>()
    private static let kinds: Set<String> = ["workspaceBegin", "workspaceManifest", "workspaceManifestEnd", "workspaceChunk", "workspaceFileEnd", "workspaceEnd", "workspaceAck", "workspaceNeed", "workspaceAccepted"]
    init(normalLimit: Int) { self.normalLimit = normalLimit }
    func accept(_ frame: Data) throws {
        guard frame.count <= 8 * 1024 * 1024,
              let value = try JSONSerialization.jsonObject(with: frame) as? [String: Any] else { throw WorkspaceWireError.invalidFrame }
        if let kind = value["kind"] as? String, Self.kinds.contains(kind) {
            guard frame.count <= 1024 * 1024, let id = value["transferId"] as? String,
                  !id.isEmpty, id.utf8.count <= 128 else { throw WorkspaceWireError.invalidFrame }
            if activeID == nil {
                guard !finished.contains(id), finished.count < 122 else { throw WorkspaceWireError.invalidFrame }
                activeID = id; usedBytes = 0; usedFrames = 0
            }
            guard activeID == id else { throw WorkspaceWireError.invalidFrame }
            usedBytes += frame.count; usedFrames += 1
            guard usedBytes <= WorkspaceWirePolicy.transferBytes,
                  usedFrames <= WorkspaceWirePolicy.transferFrames else { throw WorkspaceWireError.invalidFrame }
            if kind == "workspaceEnd" || kind == "workspaceAccepted" { finished.insert(id); activeID = nil }
        } else {
            normalBytes += frame.count
            guard normalBytes <= normalLimit else { throw WorkspaceWireError.invalidFrame }
        }
    }
}
