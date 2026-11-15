import ArgumentParser
import Containerization
import ContainerizationOCI
import CryptoKit
import Foundation
import Dispatch
import Darwin

struct Input: ReaderStream {
    let data: Data
    func stream() -> AsyncStream<Data> {
        AsyncStream { $0.yield(data); $0.finish() }
    }
}

/// Single-reader bounded framing for trusted host stdin. EOF is cancellation,
/// including while the guest is idle between operations.
final class StandardInputFrames: @unchecked Sendable {
    private var pending = Data()
    private var bytes = 0
    func next(limit: Int) throws -> Data? {
        while true {
            if let newline = pending.firstIndex(of: 10) {
                let count = pending.distance(from: pending.startIndex, to: newline) + 1
                guard count <= limit else { throw ValidationError("stdin frame limit") }
                let frame = pending.prefix(count)
                pending.removeFirst(count)
                return Data(frame)
            }
            guard pending.count <= limit else { throw ValidationError("stdin frame limit") }
            var buffer = [UInt8](repeating: 0, count: 65536)
            let count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
            if count < 0 {
                if errno == EINTR { continue }
                throw ValidationError("stdin read failed")
            }
            if count == 0 {
                guard pending.isEmpty else { throw ValidationError("stdin incomplete frame") }
                return nil
            }
            bytes += count
            guard bytes <= 256 * 1024 * 1024 else { throw ValidationError("stdin total limit") }
            pending.append(contentsOf: buffer.prefix(count))
        }
    }
    func close() { _ = Darwin.close(STDIN_FILENO) }
}

final class InteractiveInput: ReaderStream, @unchecked Sendable {
    private let values: AsyncStream<Data>
    private let continuation: AsyncStream<Data>.Continuation
    init(initial: Data) {
        let pair = AsyncStream<Data>.makeStream(bufferingPolicy: .bufferingOldest(2))
        values = pair.stream
        continuation = pair.continuation
        continuation.yield(initial)
    }
    func stream() -> AsyncStream<Data> { values }
    func send(_ data: Data) throws {
        switch continuation.yield(data) {
        case .enqueued: return
        case .dropped, .terminated: throw ValidationError("stdin backlog limit")
        @unknown default: throw ValidationError("stdin stream state")
        }
    }
    func finish() { continuation.finish() }
}

final class Output: Writer, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private let limit: Int
    private let handle: FileHandle
    private let diagnostic: Bool
    init(limit: Int, handle: FileHandle, diagnostic: Bool = false) { self.limit = limit; self.handle = handle; self.diagnostic = diagnostic }
    func write(_ data: Data) throws {
        lock.lock(); defer { lock.unlock() }
        guard data.count <= limit - count else { throw ValidationError("guest output limit exceeded") }
        count += data.count
        if diagnostic {
            var frame = try JSONSerialization.data(withJSONObject: ["kind":"guestDiagnostic", "data":data.base64EncodedString()])
            frame.append(10)
            try handle.write(contentsOf: frame)
        } else {
            try handle.write(contentsOf: data)
        }
    }
    func close() throws {}
}

func boundedFile(_ path: String, limit: Int) throws -> Data {
    let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
    defer { try? handle.close() }
    let data = try handle.read(upToCount: limit + 1) ?? Data()
    guard data.count <= limit else { throw ValidationError("input file limit exceeded") }
    return data
}

actor Lifetime {
    let container: LinuxContainer
    private var stopTask: Task<Void, Error>?
    private(set) var cancelled = false
    init(_ container: LinuxContainer) { self.container = container }
    func stop() async throws {
        if let stopTask { return try await stopTask.value }
        let container = self.container
        let task = Task { try await container.stop() }
        stopTask = task
        try await task.value
    }
    func cancel() async {
        cancelled = true
        do { try await stop() } catch { /* Main path reports the shared stop error. */ }
    }
}

/// Developer-only executable. No Chat registration or host directory mounts.
struct Run: AsyncParsableCommand {
    @Option var runtimeRoot: String
    @Option var kernel: String
    @Option var supervisor: String
    @Option var request: String?
    @Flag var interactive = false

    func run() async throws {
        let runtimeLock = try ExecutionRuntimeLock(runtimeRoot: URL(fileURLWithPath: runtimeRoot))
        defer { runtimeLock.unlock() }
        let kernelData = try boundedFile(kernel, limit: 64 * 1024 * 1024)
        let kernelDigest = SHA256.hash(data: kernelData).map { String(format: "%02x", $0) }.joined()
        guard kernelDigest == "67bac9f416af4cdc9b151e4ba4962d6515e0ad7acc53816761cf964aa6af6ea0" else {
            throw ValidationError("kernel digest mismatch")
        }
        let scriptData = try boundedFile(supervisor, limit: 64 * 1024)
        guard let script = String(data: scriptData, encoding: .utf8) else { throw ValidationError("invalid supervisor encoding") }
        let frames = interactive ? StandardInputFrames() : nil
        let input: Data
        if let frames {
            guard request == nil, let initial = try frames.next(limit: 32 * 1024 * 1024) else { throw ValidationError("interactive initial frame missing") }
            input = initial
        } else {
            guard let request else { throw ValidationError("batch request missing") }
            input = try boundedFile(request, limit: 32 * 1024 * 1024)
        }
        guard let fields = try JSONSerialization.jsonObject(with: input) as? [String: Any],
              let runID = fields["runId"] as? String, let generation = fields["generation"] as? String,
              !runID.isEmpty, runID.count <= 128, !generation.isEmpty, generation.count <= 128 else {
            throw ValidationError("invalid execution identity")
        }
        guard (fields["mode"] as? String == "interactive") == interactive else { throw ValidationError("execution mode mismatch") }
        func phase(_ value: String) throws {
            var data = try JSONSerialization.data(withJSONObject: ["kind":"hostDiagnostic", "runId":runID, "generation":generation, "phase":value])
            data.append(10)
            try FileHandle.standardError.write(contentsOf: data)
        }
        let channel = interactive ? InteractiveInput(initial: input) : nil
        let root = URL(fileURLWithPath: runtimeRoot)
        let store = try ImageStore(path: root, contentStore: LocalContentStore(path: root.appendingPathComponent("content")))
        let image = try await store.get(reference: "deepfield.local/coding:runtime-2", pull: false)
        let index = try await image.index()
        guard index.manifests.count == 1,
              index.manifests[0].digest == "sha256:2be3efe0de144489e9e1837c363e1015aca05d9a7b8bffbedc9c6a0be4aebdb9" else {
            throw ValidationError("runtime digest mismatch")
        }
        let initImage = try await store.get(reference: "ghcr.io/apple/containerization/vminit:0.54.0", pull: false)
        let initIndex = try await initImage.index()
        guard initIndex.manifests.count == 1,
              initIndex.manifests[0].digest == "sha256:9a96afedb91d48be2b089c97664045acd8832fbe6ccac336876fa93ff58cd7fe" else {
            throw ValidationError("init image digest mismatch")
        }
        try phase("initializing")
        var manager = try await ContainerManager(
            kernel: Kernel(path: URL(fileURLWithPath: kernel), platform: .linuxArm),
            initfsReference: "ghcr.io/apple/containerization/vminit:0.54.0", imageStore: store, network: nil)
        let containerID = "deepfield-" + UUID().uuidString.lowercased()
        try phase("unpacking")
        let container = try await manager.create(containerID, image: image,
            rootfsSizeInBytes: 512 * 1024 * 1024, networking: false,
            vm: VMResources(cpus: 2, memoryInBytes: 512 * 1024 * 1024)) { config in
                config.cpus = 2
                config.memoryInBytes = 384 * 1024 * 1024
                config.process.arguments = ["/usr/local/bin/python3", "-I", "-S", "-c", script]
                config.process.environmentVariables = ["PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8"]
                config.process.workingDirectory = "/"
                if let channel { config.process.stdin = channel }
                else { config.process.stdin = Input(data: input) }
                config.process.stdout = Output(limit: 64 * 1024 * 1024, handle: .standardOutput)
                config.process.stderr = Output(limit: 64 * 1024, handle: .standardError, diagnostic: true)
                // Only the trusted supervisor receives mount authority.
                config.process.capabilities.bounding.append(.sysAdmin)
                config.process.capabilities.effective.append(.sysAdmin)
                config.process.capabilities.permitted.append(.sysAdmin)
            }
        let lifetime = Lifetime(container)
        var stopped = false
        func receipt(_ state: String) throws {
            var data = try JSONSerialization.data(withJSONObject: ["kind":"hostStop", "runId":runID, "generation":generation, "state":state])
            data.append(10)
            try FileHandle.standardError.write(contentsOf: data)
        }
        do {
            try phase("starting")
            try await container.create()
            try await container.start()
            try phase("running")
            signal(SIGTERM, SIG_IGN)
            let cancellation = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
            cancellation.setEventHandler { Task { await lifetime.cancel() } }
            cancellation.resume()
            defer { cancellation.cancel() }

            let inputTask: Task<Void, Never>?
            if let frames, let channel {
                inputTask = Task.detached {
                    do {
                        var sequence = 0
                        var operations = Set<String>()
                        while let frame = try frames.next(limit: 2 * 1024 * 1024) {
                            guard let operation = try JSONSerialization.jsonObject(with: frame) as? [String: Any],
                                  operation["version"] as? Int == 1,
                                  operation["runId"] as? String == runID,
                                  operation["generation"] as? String == generation,
                                  operation["sequence"] as? Int == sequence + 1,
                                  sequence < 120,
                                  let operationID = operation["operationId"] as? String,
                                  !operationID.isEmpty, operationID.count <= 128,
                                  operations.insert(operationID).inserted else { throw ValidationError("operation identity or sequence") }
                            sequence += 1
                            try channel.send(frame)
                        }
                        channel.finish()
                        await lifetime.cancel()
                    } catch {
                        channel.finish()
                        await lifetime.cancel()
                    }
                }
            } else { inputTask = nil }
            defer { inputTask?.cancel(); frames?.close(); channel?.finish() }

            // 8 commands * 30s + 60s cleanup/export budget, not a per-command deadline.
            let status = try await container.wait(timeoutInSeconds: interactive ? 1260 : 300)
            try await lifetime.stop()
            stopped = true
            try receipt("stopped")
            try manager.delete(containerID)
            if await lifetime.cancelled { throw ExitCode(130) }
            if status.exitCode != 0 { throw ExitCode(status.exitCode) }
        } catch {
            let original = error
            if !stopped {
                do {
                    try await lifetime.stop()
                    stopped = true
                    try receipt("stopped")
                    try manager.delete(containerID)
                } catch {
                    try receipt("unknown")
                    throw ValidationError("Execution failed: \(original); cleanup failed: \(error)")
                }
            }
            throw original
        }
    }
}


@main
struct DeepfieldExecutionProbe: AsyncParsableCommand {
    static let configuration = CommandConfiguration(
        subcommands: [Run.self, Prepare.self], defaultSubcommand: Run.self)
}
