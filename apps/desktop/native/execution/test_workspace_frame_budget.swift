import Foundation

@main struct FrameBudgetChecks {
    static func frame(_ kind: String, _ id: String, _ data: String = "") throws -> Data {
        try JSONSerialization.data(withJSONObject: ["kind": kind, "transferId": id, "data": data])
    }
    static func main() throws {
        let meter = WorkspaceFrameBudget(normalLimit: 100)
        let payload = String(repeating: "A", count: 256 * 1024)
        for transfer in 0..<4 {
            let id = String(transfer)
            for _ in 0..<80 { try meter.accept(frame("workspaceChunk", id, payload)) }
            try meter.accept(frame("workspaceEnd", id))
        }
        // More than 64 MiB of bounded content has passed, yet command output
        // still has its own small allowance and transfer IDs cannot be replayed.
        try meter.accept(JSONSerialization.data(withJSONObject: ["kind": "operation", "output": "ok"]))
        do { try meter.accept(frame("workspaceChunk", "0")); fatalError("replayed transfer accepted") }
        catch WorkspaceWireError.invalidFrame { }
        do { try meter.accept(JSONSerialization.data(withJSONObject: ["kind": "operation", "output": payload])); fatalError("command output inherited content allowance") }
        catch WorkspaceWireError.invalidFrame { }
        let bounded = WorkspaceFrameBudget(normalLimit: 100)
        var rejected = false
        for _ in 0...(WorkspaceWirePolicy.transferBytes / payload.utf8.count + 1) {
            do { try bounded.accept(frame("workspaceChunk", "one", payload)) }
            catch WorkspaceWireError.invalidFrame { rejected = true; break }
        }
        precondition(rejected, "a single transfer must stay bounded")
        print("workspace framing: repeated transfers, per-transfer cap, replay and separate output allowance passed")
    }
}
