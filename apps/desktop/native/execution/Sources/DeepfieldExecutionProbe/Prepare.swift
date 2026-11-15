import ArgumentParser
import Containerization
import ContainerizationOCI
import CryptoKit
import Foundation

/// Offline preparation from a trusted, versioned component bundle. No guest code
/// runs here; every referenced blob is checked before the library imports it.
struct Prepare: AsyncParsableCommand {
    @Option var componentBundle: String
    @Option var runtimeRoot: String
    /// Read-only health check; never creates an ImageStore or starts a VM.
    @Flag var validateOnly = false
    @Flag var repair = false
    @Option var kernel: String?
    @Option var supervisor: String?

    private func object(_ url: URL, maxBytes: Int) throws -> [String: Any] {
        guard let value = try JSONSerialization.jsonObject(with: boundedFile(url.path, limit: maxBytes)) as? [String: Any] else {
            throw ValidationError("invalid component metadata")
        }
        return value
    }
    private func checkedBlob(_ root: URL, descriptor: [String: Any]) throws -> URL {
        guard let digest = descriptor["digest"] as? String, digest.hasPrefix("sha256:"), digest.count == 71,
              digest.dropFirst(7).allSatisfy({ "0123456789abcdef".contains($0) }),
              let size = descriptor["size"] as? Int, size >= 0, size <= 512 * 1024 * 1024 else {
            throw ValidationError("invalid component descriptor")
        }
        let file = root.appendingPathComponent("blobs/sha256/" + digest.dropFirst(7))
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              (attributes[.size] as? NSNumber)?.intValue == size else { throw ValidationError("component blob type/size mismatch") }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hash = SHA256()
        var count = 0
        while let data = try handle.read(upToCount: 1024 * 1024), !data.isEmpty {
            count += data.count
            guard count <= size else { throw ValidationError("component blob changed") }
            hash.update(data: data)
        }
        let actual = hash.finalize().map { String(format: "%02x", $0) }.joined()
        guard count == size, "sha256:" + actual == digest else { throw ValidationError("component checksum mismatch") }
        return file
    }
    private func verify(_ root: URL, expected: String) throws {
        let index = try object(root.appendingPathComponent("index.json"), maxBytes: 64 * 1024)
        try verifyIndex(root, index: index, expected: expected)
    }
    private func verifyIndex(_ root: URL, index: [String: Any], expected: String) throws {
        guard let manifests = index["manifests"] as? [[String: Any]], manifests.count == 1,
              manifests[0]["digest"] as? String == expected else { throw ValidationError("component version mismatch") }
        let manifest = try object(checkedBlob(root, descriptor: manifests[0]), maxBytes: 1024 * 1024)
        guard let config = manifest["config"] as? [String: Any], let layers = manifest["layers"] as? [[String: Any]], layers.count <= 32 else {
            throw ValidationError("invalid component manifest")
        }
        _ = try checkedBlob(root, descriptor: config)
        for layer in layers { _ = try checkedBlob(root, descriptor: layer) }
    }
    private func verifyInstalled(_ target: URL) throws {
        let attributes = try FileManager.default.attributesOfItem(atPath: target.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw ValidationError("runtime root is not a directory") }
        // Containerization 0.54 keeps task files in containers/ and initfs.ext4.
        // Only the two fixed image references and their content are immutable.
        // Read the store format directly: constructing ImageStore would mkdir.
        let state = try object(target.appendingPathComponent("state.json"), maxBytes: 64 * 1024)
        let content = target.appendingPathComponent("content")
        for (reference, expected) in [
            ("deepfield.local/coding:runtime-2", "sha256:2be3efe0de144489e9e1837c363e1015aca05d9a7b8bffbedc9c6a0be4aebdb9"),
            ("ghcr.io/apple/containerization/vminit:0.54.0", "sha256:9a96afedb91d48be2b089c97664045acd8832fbe6ccac336876fa93ff58cd7fe"),
        ] {
            guard let descriptor = state[reference] as? [String: Any] else { throw ValidationError("runtime image reference missing: \(reference)") }
            let index = try object(checkedBlob(content, descriptor: descriptor), maxBytes: 64 * 1024)
            try verifyIndex(content, index: index, expected: expected)
        }
    }
    private func checkSpace(bundle: URL, parent: URL) throws {
        var bundleBytes: UInt64 = 0
        guard let entries = FileManager.default.enumerator(atPath: bundle.path) else { throw ValidationError("component bundle unavailable") }
        for case let relative as String in entries {
            let attributes = try FileManager.default.attributesOfItem(atPath: bundle.appendingPathComponent(relative).path)
            let type = attributes[.type] as? FileAttributeType
            guard type == .typeRegular || type == .typeDirectory else { throw ValidationError("invalid component bundle file type") }
            if type == .typeRegular { bundleBytes += (attributes[.size] as? NSNumber)?.uint64Value ?? 0 }
        }
        let filesystem = try FileManager.default.attributesOfFileSystem(forPath: parent.path)
        guard let available = (filesystem[.systemFreeSize] as? NSNumber)?.uint64Value else { throw ValidationError("runtime disk space unavailable") }
        // Source import/staging plus a bounded task filesystem reserve. Check
        // under the mutation lock after reclaiming abandoned preparation files.
        guard available >= bundleBytes * 2 + 512 * 1024 * 1024 else { throw ValidationError("execution_space_insufficient") }
    }
    func run() async throws {
        guard !(validateOnly && repair) else { throw ValidationError("validate-only and repair are mutually exclusive") }
        let target = URL(fileURLWithPath: runtimeRoot)
        let runtimeLock = try ExecutionRuntimeLock(runtimeRoot: target, shared: validateOnly)
        defer { runtimeLock.unlock() }
        if let kernel {
            let data = try boundedFile(kernel, limit: 64 * 1024 * 1024)
            let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            guard digest == "67bac9f416af4cdc9b151e4ba4962d6515e0ad7acc53816761cf964aa6af6ea0" else { throw ValidationError("kernel digest mismatch") }
        }
        if let supervisor {
            let data = try boundedFile(supervisor, limit: 64 * 1024)
            guard String(data: data, encoding: .utf8) != nil else { throw ValidationError("invalid supervisor encoding") }
        }
        if validateOnly {
            try verifyInstalled(target)
            print("{\"ready\":true}")
            return
        }
        let parent = target.deletingLastPathComponent()
        let previous = parent.appendingPathComponent("previous-" + target.lastPathComponent)
        // Recover an interrupted replacement before touching its old generation.
        if !FileManager.default.fileExists(atPath: target.path), FileManager.default.fileExists(atPath: previous.path) {
            try FileManager.default.moveItem(at: previous, to: target)
        }
        if !repair, FileManager.default.fileExists(atPath: target.path) {
            try verifyInstalled(target)
            print("{\"ready\":true}")
            return
        }
        let bundle = URL(fileURLWithPath: componentBundle)
        let runtime = bundle.appendingPathComponent("runtime")
        let initImage = bundle.appendingPathComponent("init")
        try verify(runtime, expected: "sha256:2be3efe0de144489e9e1837c363e1015aca05d9a7b8bffbedc9c6a0be4aebdb9")
        try verify(initImage, expected: "sha256:9a96afedb91d48be2b089c97664045acd8832fbe6ccac336876fa93ff58cd7fe")
        // Every mutating process holds the same exclusive lock, including Run.
        for entry in try FileManager.default.contentsOfDirectory(at: parent, includingPropertiesForKeys: nil) {
            let name = entry.lastPathComponent
            if name.hasPrefix("preparing-"), UUID(uuidString: String(name.dropFirst(10))) != nil {
                try FileManager.default.removeItem(at: entry)
            }
        }
        try checkSpace(bundle: bundle, parent: parent)
        let staging = parent.appendingPathComponent("preparing-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        do {
            let store = try ImageStore(path: staging, contentStore: LocalContentStore(path: staging.appendingPathComponent("content")))
            _ = try await store.load(from: runtime)
            _ = try await store.load(from: initImage)
            try verifyInstalled(staging)
            if FileManager.default.fileExists(atPath: previous.path) { try FileManager.default.removeItem(at: previous) }
            let replacing = FileManager.default.fileExists(atPath: target.path)
            if replacing { try FileManager.default.moveItem(at: target, to: previous) }
            do { try FileManager.default.moveItem(at: staging, to: target) }
            catch let activationError {
                if replacing {
                    do { try FileManager.default.moveItem(at: previous, to: target) }
                    catch { throw ValidationError("Runtime activation failed: \(activationError); rollback failed: \(error)") }
                }
                throw activationError
            }
            if replacing { try FileManager.default.removeItem(at: previous) }
            print("{\"ready\":true}")
        } catch let preparationError {
            do { if FileManager.default.fileExists(atPath: staging.path) { try FileManager.default.removeItem(at: staging) } }
            catch { throw ValidationError("Runtime preparation failed: \(preparationError); staging cleanup failed: \(error)") }
            throw preparationError
        }
    }
}
