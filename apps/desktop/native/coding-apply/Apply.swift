import CryptoKit
import Darwin
import Foundation

// Source-side operations resolve complete relative paths beneath the pinned
// root in the kernel. No realpath/check-then-write fallback is permitted.
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c
let openBoundary = O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_CLOEXEC
let renameBoundary = UInt32(RENAME_NOFOLLOW_ANY | RENAME_RESOLVE_BENEATH)
let atBoundary = AT_SYMLINK_NOFOLLOW_ANY | AT_RESOLVE_BENEATH
let legacyFile = 1024 * 1024
let maxFile = 64 * 1024 * 1024
let maxChunk = 256 * 1024
let maxContentFrame = 1024 * 1024

struct Failure: Error { let code: String; init(_ code: String) { self.code = code } }
func checked(_ result: Int32, _ code: String) throws { if result < 0 { throw Failure(code) } }
func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
func identity(_ fd: Int32) throws -> stat { var value = stat(); try checked(fstat(fd, &value), "identity_unavailable"); return value }
func same(_ left: stat, _ right: stat) -> Bool { left.st_dev == right.st_dev && left.st_ino == right.st_ino }
func pathOf(_ fd: Int32) throws -> String {
    var value = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    try checked(fcntl(fd, F_GETPATH, &value), "identity_unavailable")
    return String(cString: value)
}
func sync(_ fd: Int32, full: Bool = false) throws {
    try checked(fsync(fd), "journal_io")
    if full { try checked(fcntl(fd, F_FULLFSYNC), "journal_io") }
}
func writeAll(_ fd: Int32, _ data: Data) throws {
    try data.withUnsafeBytes { bytes in
        var offset = 0
        while offset < bytes.count {
            let written = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
            if written < 0 && errno == EINTR { continue }
            guard written > 0 else { throw Failure("write_io") }
            offset += written
        }
    }
}
func readAll(_ fd: Int32, limit: Int) throws -> Data {
    var output = Data(); var buffer = [UInt8](repeating: 0, count: 65536)
    while true {
        let count = Darwin.read(fd, &buffer, min(buffer.count, limit + 1 - output.count))
        if count < 0 && errno == EINTR { continue }
        if count < 0 { throw Failure("read_io") }
        if count == 0 { return output }
        output.append(contentsOf: buffer.prefix(count))
        if output.count > limit { throw Failure("file_limit") }
    }
}
final class InputFrames {
    var pending = Data()
    func next(_ fd: Int32, limit: Int) throws -> Data {
        while true {
            if let newline = pending.firstIndex(of: 10) {
                let size = pending.distance(from: pending.startIndex, to: newline)
                guard size + 1 <= limit else { throw Failure("invalid_request") }
                let frame = Data(pending.prefix(size)); pending.removeFirst(size + 1); return frame
            }
            guard pending.count < limit else { throw Failure("invalid_request") }
            var buffer = [UInt8](repeating: 0, count: min(65536, limit - pending.count))
            let count = Darwin.read(fd, &buffer, buffer.count)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { throw Failure("owner_lost") }
            pending.append(contentsOf: buffer.prefix(count))
        }
    }
}
let inputFrames = InputFrames()
func readFrame(_ fd: Int32, limit: Int) throws -> Data { try inputFrames.next(fd, limit: limit) }
func plainFile(_ info: stat, limit: Int = maxFile) throws {
    guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          info.st_size >= 0, info.st_size <= limit, info.st_mode & 0o7000 == 0,
          info.st_flags == 0 else { throw Failure("unsupported_file") }
}
struct TextValidation {
    var remaining = 0; var lower: UInt8 = 0x80; var upper: UInt8 = 0xbf
    mutating func append(_ bytes: Data) throws {
        for byte in bytes {
            if remaining > 0 {
                guard byte >= lower && byte <= upper else { throw Failure("unsupported_file") }
                remaining -= 1; lower = 0x80; upper = 0xbf
            } else {
                switch byte {
                case 1...0x7f: break
                case 0xc2...0xdf: remaining = 1
                case 0xe0: remaining = 2; lower = 0xa0
                case 0xe1...0xec, 0xee...0xef: remaining = 2
                case 0xed: remaining = 2; upper = 0x9f
                case 0xf0: remaining = 3; lower = 0x90
                case 0xf1...0xf3: remaining = 3
                case 0xf4: remaining = 3; upper = 0x8f
                default: throw Failure("unsupported_file")
                }
            }
        }
    }
    func finish() throws { guard remaining == 0 else { throw Failure("unsupported_file") } }
}
struct FileImage { let hash: String; let bytes: Int; let info: stat }
func streamFile(_ fd: Int32, copyTo: Int32? = nil, text: Bool = false) throws -> FileImage {
    let before = try identity(fd); try plainFile(before)
    guard lseek(fd, 0, SEEK_SET) == 0 else { throw Failure("read_io") }
    var hash = SHA256(); var validation = TextValidation(); var total = 0
    var buffer = [UInt8](repeating: 0, count: 65536)
    while true {
        let count = Darwin.read(fd, &buffer, buffer.count)
        if count < 0 && errno == EINTR { continue }
        guard count >= 0 else { throw Failure("read_io") }
        if count == 0 { break }
        total += count; guard total <= maxFile else { throw Failure("file_limit") }
        let data = Data(buffer.prefix(count)); hash.update(data: data)
        if text { try validation.append(data) }
        if let copyTo { try writeAll(copyTo, data) }
    }
    if text { try validation.finish() }
    let after = try identity(fd)
    guard same(before, after), before.st_size == after.st_size,
          before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec, before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
          before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec, before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec,
          total == before.st_size else { throw Failure("source_changed") }
    return FileImage(hash: hash.finalize().map { String(format: "%02x", $0) }.joined(), bytes: total, info: before)
}
func beneath(_ root: Int32, _ path: String, _ flags: Int32 = O_RDONLY | O_NONBLOCK) throws -> Int32 {
    let fd = openat(root, path, flags | openBoundary)
    if fd < 0 { throw Failure(errno == ENOENT ? "not_found" : "unsafe_path") }
    return fd
}
func filesystem(_ fd: Int32) throws {
    var info = statfs(); try checked(fstatfs(fd, &info), "unsupported_filesystem")
    let name = withUnsafeBytes(of: &info.f_fstypename) { String(cString: $0.baseAddress!.assumingMemoryBound(to: CChar.self)) }
    guard name == "apfs" else { throw Failure("unsupported_filesystem") }
}

func privateDirectory(_ path: String) throws -> Int32 {
    let fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    guard fd >= 0 else { throw Failure("unsafe_storage") }
    do {
        let info = try identity(fd)
        guard info.st_uid == geteuid(), info.st_mode & 0o077 == 0,
              try pathOf(fd) == path else { throw Failure("unsafe_storage") }
        return fd
    } catch { close(fd); throw error }
}

func probe(_ path: String) throws {
    let root = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    guard root >= 0 else { throw Failure("unsafe_storage") }; defer { close(root) }
    try filesystem(root)
    let prefix = ".apply-probe-" + UUID().uuidString
    let a = prefix + "-a", b = prefix + "-b"
    let first = openat(root, a, O_WRONLY | O_CREAT | O_EXCL | openBoundary, 0o600)
    guard first >= 0 else { throw Failure("unsupported_boundary") }; close(first)
    let second = openat(root, b, O_WRONLY | O_CREAT | O_EXCL | openBoundary, 0o600)
    guard second >= 0 else { throw Failure("unsupported_boundary") }; close(second)
    defer { _ = unlinkat(root, a, atBoundary); _ = unlinkat(root, b, atBoundary) }
    try checked(renameatx_np(root, a, root, b, UInt32(RENAME_SWAP) | renameBoundary), "unsupported_boundary")
    try checked(unlinkat(root, a, atBoundary), "unsupported_boundary")
    try checked(renameatx_np(root, b, root, a, UInt32(RENAME_EXCL) | renameBoundary), "unsupported_boundary")
}

struct Change: Codable {
    let path: String; let kind: String
    let beforeHash: String?; let afterHash: String?
    let beforeBytes: Int; let mode: UInt16; let afterBase64: String?
    let afterBytes: Int?; let afterMode: UInt16?
    enum CodingKeys: String, CodingKey { case path, kind, beforeHash, afterHash, beforeBytes, mode, afterBase64, afterBytes, afterMode }
    func encode(to encoder: Encoder) throws {
        var value = encoder.container(keyedBy: CodingKeys.self)
        try value.encode(path, forKey: .path); try value.encode(kind, forKey: .kind)
        try value.encodeIfPresent(beforeHash, forKey: .beforeHash); try value.encodeIfPresent(afterHash, forKey: .afterHash)
        try value.encode(beforeBytes, forKey: .beforeBytes); try value.encode(mode, forKey: .mode)
        try value.encodeIfPresent(afterBytes, forKey: .afterBytes); try value.encodeIfPresent(afterMode, forKey: .afterMode)
        // A recovery journal contains facts, not a replayable write payload.
    }
}
struct Pause: Codable { let phase: String; let index: Int? }
struct BaselineLink: Decodable { let path: String; let target: String }
struct Request: Decodable {
    let version: Int; let action: String; let operationId: String
    let fingerprint: String; let revision: String
    let sourcePath: String; let sourceDevice: UInt64; let sourceInode: UInt64
    let baselineLinks: [BaselineLink]?
    let storagePath: String; let coordinationPath: String?; let changes: [Change]?; let testPause: Pause?
}
struct ContentFrame: Decodable {
    let kind: String; let index: Int?; let offset: Int?; let data: String?
}
struct FileState: Codable {
    let change: Change
    var state = "pending"; var error: String?
    var stage: String?; var backup: String?
    var baselineBackup: String?
    var candidateInode: UInt64?; var originalInode: UInt64?
    var originalGroup: UInt32?
    var targetMode: UInt16?
}
struct DirectoryState: Codable {
    let path: String; let stage: String
    var state = "intent"; var inode: UInt64?
}
struct ParentIdentity: Codable { let path: String; let inode: UInt64 }
struct Journal: Codable {
    let version: Int; let operationId: String; let fingerprint: String; let revision: String
    let sourcePath: String; let sourceDevice: UInt64; let sourceInode: UInt64
    var status = "in_progress"; var error: String?
    var files: [FileState]; var directories: [DirectoryState] = []
    var parents: [ParentIdentity] = []
}
let protectedNames: Set<String> = [".git", ".hg", ".svn", ".ssh", ".aws", ".azure", ".gnupg", ".config", ".codex", ".claude", ".gemini", ".kube", ".docker", ".npmrc", ".pypirc", ".netrc", ".envrc", ".gitconfig", ".git-credentials", ".ds_store", "secrets.json", "deepfield.sqlite", "deepfield.sqlite-wal", "deepfield.sqlite-shm", "trace.sqlite", "trace.sqlite-wal", "trace.sqlite-shm", "trace-content.sqlite", "trace-content.sqlite-wal", "trace-content.sqlite-shm", "node_modules", ".venv", "venv", ".pnpm-store"]
func protected(_ name: String) -> Bool {
    let value = name.lowercased()
    return protectedNames.contains(value) || value == ".env" || value.hasPrefix(".env.") || value.hasPrefix(".deepfield-apply-") || [".pem", ".key", ".p12", ".pfx"].contains(where: value.hasSuffix)
}
func relativePath(_ value: String, protect: Bool = true) throws {
    let parts = value.split(separator: "/", omittingEmptySubsequences: false)
    guard !value.isEmpty, value.utf8.count <= 4096, parts.count <= 128,
          !value.contains("\\"), !value.contains(":"),
          !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
          !parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." || $0.utf8.count > 255 || $0.hasSuffix(".") || $0.hasSuffix(" ") || (protect && protected(String($0))) }) else { throw Failure("unsafe_path") }
}
func hashValid(_ value: String) -> Bool { value.count == 64 && value.allSatisfy { "0123456789abcdef".contains($0) } }
func emit(_ value: [String: Any]) throws {
    var data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    data.append(10); try FileHandle.standardOutput.write(contentsOf: data)
}
func durableObject(_ root: Int32, _ path: String, _ data: Data, mode: mode_t = 0o400) throws {
    let fd = openat(root, path, O_WRONLY | O_CREAT | O_EXCL | openBoundary, mode)
    guard fd >= 0 else { throw Failure("journal_io") }; defer { close(fd) }
    try writeAll(fd, data); try sync(fd, full: true); try sync(root)
}
func metadataSupported(_ fd: Int32, replacing: Bool = true) throws {
    // Ordinary text/mode preservation is the first Apply contract. Dropping a
    // source ACL or security xattr during replacement would widen permissions.
    if replacing { guard flistxattr(fd, nil, 0, 0) == 0 else { throw Failure("unsupported_metadata") } }
    guard let acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED) else {
        if errno == ENOENT { return }
        throw Failure("unsupported_metadata")
    }
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
    var entry: acl_entry_t?
    if acl_get_entry(acl, Int32(ACL_FIRST_ENTRY.rawValue), &entry) == 0 { throw Failure("unsupported_metadata") }
}

final class ApplyOwner {
    let request: Request; let store: Int32; let control: Int32; let prefix: String
    let ownerPID = getppid()
    var root: Int32 = -1; var rootInfo: stat?
    var journal: Journal?
    init(_ request: Request) throws {
        self.request = request
        guard [1, 2].contains(request.version), ["apply", "inspect"].contains(request.action),
              request.operationId.count <= 128, !request.operationId.isEmpty,
              request.operationId.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }),
              hashValid(request.fingerprint), hashValid(request.revision) else { throw Failure("invalid_request") }
        store = try privateDirectory(request.storagePath)
        do { control = try privateDirectory(request.coordinationPath ?? request.storagePath) }
        catch { close(store); throw error }
        prefix = "op-" + digest(Data(request.operationId.utf8))
        #if !DEEPFIELD_APPLY_TESTING
        if request.testPause != nil { close(control); close(store); throw Failure("testing_unavailable") }
        #endif
    }
    deinit { if root >= 0 { close(root) }; close(control); close(store) }
    var journalName: String { prefix + ".json" }
    func live() throws { guard getppid() == ownerPID else { throw Failure("owner_lost") } }
    func checkpoint(_ phase: String, _ index: Int? = nil) throws {
        try live()
        var value: [String: Any] = ["kind":"checkpoint", "phase":phase]
        if let index { value["index"] = index }
        try emit(value)
        #if DEEPFIELD_APPLY_TESTING
        if let pause = request.testPause, pause.phase == phase && (pause.index == nil || pause.index == index) {
            guard try readFrame(STDIN_FILENO, limit: 64) == Data("continue".utf8) else { throw Failure("owner_lost") }
        }
        #endif
        try live()
    }
    func readObject(_ name: String, limit: Int = 8 * 1024 * 1024, directory: Int32? = nil) throws -> Data? {
        let fd = openat(directory ?? store, name, O_RDONLY | O_NONBLOCK | openBoundary)
        if fd < 0 { if errno == ENOENT { return nil }; throw Failure("journal_io") }
        defer { close(fd) }
        let info = try identity(fd)
        guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1, info.st_size <= limit else { throw Failure("journal_invalid") }
        return try readAll(fd, limit: limit)
    }
    func persist() throws {
        guard let journal else { throw Failure("journal_invalid") }
        let name = prefix + "-journal-" + UUID().uuidString
        try durableObject(store, name, JSONEncoder().encode(journal), mode: 0o600)
        try checked(renameatx_np(store, name, store, journalName, renameBoundary), "journal_io")
        try sync(store)
    }
    func setActive() throws {
        if let data = try readObject("active.json", directory: control) {
            guard let active = try JSONSerialization.jsonObject(with: data) as? [String: Any], active["operationId"] as? String == request.operationId,
                  active["storagePath"] == nil || active["storagePath"] as? String == request.storagePath else { throw Failure("recovery_required") }
        }
        let name = "active-" + UUID().uuidString
        // A private recovery locator, never an authorization or an opened path.
        try durableObject(control, name, try JSONSerialization.data(withJSONObject: ["operationId":request.operationId, "storagePath":request.storagePath]), mode: 0o600)
        try checked(renameatx_np(control, name, control, "active.json", renameBoundary), "journal_io"); try sync(control)
    }
    func clearActiveIfKnown() throws {
        guard let journal, !journal.files.contains(where: { $0.state == "unknown" || $0.state == "intent" }), !journal.directories.contains(where: { $0.state == "unknown" || $0.state == "intent" }) else { return }
        if let data = try readObject("active.json", directory: control), let active = try JSONSerialization.jsonObject(with: data) as? [String: Any], active["operationId"] as? String == request.operationId,
           active["storagePath"] == nil || active["storagePath"] as? String == request.storagePath {
            if unlinkat(control, "active.json", atBoundary) < 0 && errno != ENOENT { throw Failure("journal_io") }
            try sync(control)
        }
    }
    func openRoot() throws {
        guard request.sourcePath.hasPrefix("/"), request.sourcePath != "/",
              !request.sourcePath.split(separator: "/").contains(where: { protected(String($0)) }) else { throw Failure("unsafe_source") }
        root = open(request.sourcePath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard root >= 0 else { throw Failure("source_identity_changed") }
        let info = try identity(root)
        guard UInt64(info.st_dev) == request.sourceDevice, UInt64(info.st_ino) == request.sourceInode,
              try pathOf(root) == request.sourcePath else { throw Failure("source_identity_changed") }
        guard info.st_dev == (try identity(store)).st_dev else { throw Failure("unsupported_backup_volume") }
        try filesystem(root); try metadataSupported(root, replacing: false)
        try checked(flock(root, LOCK_EX | LOCK_NB), "source_busy")
        rootInfo = info
    }
    func linksCurrent() throws {
        let links = request.baselineLinks ?? []
        guard links.count <= 30000 else { throw Failure("invalid_request") }
        for link in links {
            try relativePath(link.path)
            let parts = link.path.split(separator: "/").map(String.init)
            let parentPath = parts.dropLast().joined(separator: "/")
            let parent = parentPath.isEmpty ? dup(root) : try beneath(root, parentPath, O_RDONLY | O_DIRECTORY)
            guard parent >= 0 else { throw Failure("preflight_conflict") }
            defer { close(parent) }
            var before = stat()
            guard fstatat(parent, parts.last!, &before, AT_SYMLINK_NOFOLLOW) == 0, before.st_mode & S_IFMT == S_IFLNK,
                  before.st_dev == rootInfo?.st_dev, link.target.utf8.count <= 4096 else { throw Failure("preflight_conflict") }
            var buffer = [UInt8](repeating: 0, count: 4097)
            let count = readlinkat(parent, parts.last!, &buffer, buffer.count)
            guard count >= 0, count <= 4096, Data(buffer.prefix(count)) == Data(link.target.utf8) else { throw Failure("preflight_conflict") }
            var after = stat()
            guard fstatat(parent, parts.last!, &after, AT_SYMLINK_NOFOLLOW) == 0, before.st_ino == after.st_ino,
                  before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec, before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
                  before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec, before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec else { throw Failure("preflight_conflict") }
        }
    }
    func rootCurrent() throws {
        try live()
        try linksCurrent()
        let current = open(request.sourcePath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard current >= 0 else { throw Failure("source_identity_changed") }; defer { close(current) }
        guard let info = rootInfo, same(info, try identity(current)), try pathOf(root) == request.sourcePath else { throw Failure("source_identity_changed") }
    }
    func file(_ path: String, text: Bool = false) throws -> FileImage? {
        let fd: Int32
        do { fd = try beneath(root, path) }
        catch let error as Failure { if error.code == "not_found" { return nil }; throw error }
        defer { close(fd) }
        let info = try identity(fd); try plainFile(info); try metadataSupported(fd)
        guard let rootInfo, info.st_dev == rootInfo.st_dev, info.st_uid == geteuid() else { throw Failure("unsupported_file") }
        return try streamFile(fd, text: text)
    }
    func matches(_ path: String, hash: String?, inode: UInt64? = nil, mode: UInt16? = nil, group: UInt32? = nil) throws -> Bool {
        guard let value = try file(path) else { return hash == nil }
        return hash != nil && value.hash == hash && (inode == nil || UInt64(value.info.st_ino) == inode) && (mode == nil || value.info.st_mode & 0o777 == mode) && (group == nil || value.info.st_gid == group)
    }
    func storeMatches(_ path: String, hash: String?, inode: UInt64?, mode: UInt16? = nil, group: UInt32? = nil) throws -> Bool {
        let fd = openat(store, path, O_RDONLY | O_NONBLOCK | openBoundary)
        if fd < 0 { if errno == ENOENT { return false }; throw Failure("journal_io") }; defer { close(fd) }
        let value = try streamFile(fd)
        return value.hash == hash && (inode == nil || UInt64(value.info.st_ino) == inode) && (mode == nil || value.info.st_mode & 0o777 == mode) && (group == nil || value.info.st_gid == group)
    }
    func copyBaseline(_ path: String, name: String, expected: FileImage) throws {
        let source = try beneath(root, path); defer { close(source) }
        guard same(try identity(source), expected.info) else { throw Failure("preflight_conflict") }
        let output = openat(store, name, O_WRONLY | O_CREAT | O_EXCL | openBoundary, 0o400)
        guard output >= 0 else { throw Failure("journal_io") }; defer { close(output) }
        let value = try streamFile(source, copyTo: output, text: true)
        guard value.hash == expected.hash && value.bytes == expected.bytes else { throw Failure("source_changed") }
        try sync(output, full: true); try sync(store)
    }
    func validateParents(_ path: String, capture: Bool = false) throws {
        let parts = path.split(separator: "/").map(String.init)
        if parts.count < 2 { return }
        for index in 1..<parts.count {
            let parent = parts.prefix(index).joined(separator: "/")
            let fd: Int32
            do { fd = try beneath(root, parent, O_RDONLY | O_DIRECTORY) }
            catch let error as Failure {
                if error.code == "not_found" && capture { return }
                if error.code == "not_found" { throw Failure("parent_identity_changed") }
                throw error
            }
            defer { close(fd) }
            let info = try identity(fd)
            guard let rootInfo, info.st_dev == rootInfo.st_dev,
                  try pathOf(fd).precomposedStringWithCanonicalMapping == (request.sourcePath + "/" + parent).precomposedStringWithCanonicalMapping else { throw Failure("unsafe_path") }
            try metadataSupported(fd, replacing: false)
            let known = journal!.parents.first(where: { $0.path == parent })?.inode
                ?? journal!.directories.first(where: { $0.path == parent && $0.state == "installed" })?.inode
            if let known { guard UInt64(info.st_ino) == known else { throw Failure("parent_identity_changed") } }
            else if capture { journal!.parents.append(ParentIdentity(path: parent, inode: UInt64(info.st_ino))) }
            else { throw Failure("parent_identity_changed") }
        }
    }
    func afterSize(_ change: Change) -> Int {
        if request.version == 2 { return change.afterBytes ?? -1 }
        return change.afterBase64.flatMap { Data(base64Encoded: $0) }?.count ?? 0
    }
    func validateChanges(_ changes: [Change]) throws {
        guard changes.count <= 100 else { throw Failure("change_limit") }
        var paths = Set<String>(); var total = 0; var parentPaths = Set<String>()
        let fileLimit = request.version == 2 ? maxFile : legacyFile
        for change in changes {
            try relativePath(change.path)
            let key = change.path.precomposedStringWithCanonicalMapping.lowercased()
            guard paths.insert(key).inserted, ["added", "modified", "deleted"].contains(change.kind), change.mode <= 0o777,
                  change.afterMode == nil || change.afterMode! <= 0o777,
                  change.beforeBytes >= 0, change.beforeBytes <= fileLimit else { throw Failure("invalid_change") }
            guard (change.kind == "added") == (change.beforeHash == nil), (change.kind == "deleted") == (change.afterHash == nil),
                  change.beforeHash == nil || hashValid(change.beforeHash!), change.afterHash == nil || hashValid(change.afterHash!) else { throw Failure("invalid_change") }
            let size = afterSize(change)
            if request.version == 2 {
                guard change.afterBase64 == nil, size >= 0, size <= maxFile,
                      change.kind != "deleted" || size == 0, change.kind != "added" || change.beforeBytes == 0 else { throw Failure("invalid_change") }
            } else {
                let data = change.afterBase64.flatMap { Data(base64Encoded: $0) }
                guard (change.kind == "deleted" && change.afterBase64 == nil) || (data != nil && digest(data!) == change.afterHash && data!.count <= legacyFile && !data!.contains(0) && String(data: data!, encoding: .utf8) != nil) else { throw Failure("invalid_change") }
            }
            total += change.beforeBytes + size
            guard total <= (request.version == 2 ? 512 * 1024 * 1024 : 8 * legacyFile) else { throw Failure("change_limit") }
            let components = change.path.split(separator: "/")
            for count in 1..<components.count { parentPaths.insert(components.prefix(count).joined(separator: "/")) }
            guard parentPaths.count <= 1000, parentPaths.reduce(0, { $0 + $1.utf8.count }) <= 512 * 1024 else { throw Failure("change_limit") }
        }
        for path in paths {
            let parts = path.split(separator: "/")
            for index in 1..<parts.count { if paths.contains(parts.prefix(index).joined(separator: "/")) { throw Failure("unsafe_path") } }
        }
    }
    func checkSpace(_ changes: [Change], contentReceived: Bool = false) throws {
        let bytes = changes.reduce(0) { $0 + $1.beforeBytes + (contentReceived ? 0 : afterSize($1)) } + 16 * 1024 * 1024
        for descriptor in [root, store] {
            var info = statfs(); try checked(fstatfs(descriptor, &info), "space_unavailable")
            guard info.f_bsize > 0 else { throw Failure("space_unavailable") }
            guard UInt64(info.f_bavail) >= (UInt64(bytes) + UInt64(info.f_bsize) - 1) / UInt64(info.f_bsize),
                  UInt64(info.f_ffree) >= UInt64(changes.count * 3 + 1100) else { throw Failure("insufficient_space") }
        }
    }
    func receiveContents(_ changes: [Change]) throws {
        try emit(["kind":"streamReady"])
        for (index, change) in changes.enumerated() where change.kind != "deleted" {
            let name = ".deepfield-apply-" + UUID().uuidString
            journal!.files[index].stage = name; try persist()
            let fd = openat(store, name, O_WRONLY | O_CREAT | O_EXCL | openBoundary, 0o600)
            guard fd >= 0 else { throw Failure("journal_io") }; defer { close(fd) }
            var hash = SHA256(); var text = TextValidation(); var offset = 0
            while true {
                try live()
                let data = try readFrame(STDIN_FILENO, limit: maxContentFrame)
                guard let frame = try? JSONDecoder().decode(ContentFrame.self, from: data), frame.index == index else { throw Failure("invalid_content") }
                if frame.kind == "contentEnd" {
                    try text.finish()
                    guard offset == change.afterBytes, hash.finalize().map({ String(format: "%02x", $0) }).joined() == change.afterHash else { throw Failure("invalid_content") }
                    try sync(fd, full: true); try sync(store)
                    try emit(["kind":"streamFile", "index":index, "bytes":offset]); break
                }
                guard frame.kind == "content", frame.offset == offset, let encoded = frame.data,
                      !encoded.isEmpty, encoded.utf8.count <= ((maxChunk + 2) / 3) * 4,
                      let chunk = Data(base64Encoded: encoded), !chunk.isEmpty, chunk.count <= maxChunk,
                      chunk.base64EncodedString() == encoded, chunk.count <= change.afterBytes! - offset else { throw Failure("invalid_content") }
                try text.append(chunk); try writeAll(fd, chunk); hash.update(data: chunk); offset += chunk.count
                try emit(["kind":"streamAck", "index":index, "offset":offset])
            }
        }
        let complete = try readFrame(STDIN_FILENO, limit: maxContentFrame)
        guard let frame = try? JSONDecoder().decode(ContentFrame.self, from: complete), frame.kind == "contentComplete", frame.index == nil, frame.offset == nil, frame.data == nil else { throw Failure("invalid_content") }
        try live()
    }
    func preflight(_ changes: [Change]) throws {
        try linksCurrent()
        for (index, change) in changes.enumerated() {
            do {
                try validateParents(change.path, capture: true)
                let before = try file(change.path, text: true)
                guard (change.kind == "added" && before == nil) || (before != nil && before!.hash == change.beforeHash && before!.bytes == change.beforeBytes && before!.info.st_mode & 0o777 == change.mode) else { throw Failure("preflight_conflict") }
                if let before {
                    journal!.files[index].originalInode = UInt64(before.info.st_ino)
                    journal!.files[index].originalGroup = before.info.st_gid
                    let backup = prefix + "-baseline-\(index)"
                    try copyBaseline(change.path, name: backup, expected: before)
                    journal!.files[index].baselineBackup = backup
                }
            } catch {
                journal!.files[index].state = "conflict"; journal!.files[index].error = (error as? Failure)?.code ?? "preflight_conflict"
                throw error
            }
        }
    }
    func parents(_ path: String) throws {
        let parts = path.split(separator: "/").map(String.init)
        if parts.count < 2 { return }
        for index in 1..<parts.count {
            let parent = parts.prefix(index).joined(separator: "/")
            do {
                let fd = try beneath(root, parent, O_RDONLY | O_DIRECTORY); defer { close(fd) }
                let known = journal!.parents.first(where: { $0.path == parent })?.inode
                    ?? journal!.directories.first(where: { $0.path == parent && $0.state == "installed" })?.inode
                guard UInt64(try identity(fd).st_ino) == known else { throw Failure("parent_identity_changed") }
                continue
            }
            catch let failure as Failure { if failure.code != "not_found" { throw failure } }
            try rootCurrent()
            let stage = ".deepfield-apply-" + UUID().uuidString
            journal!.directories.append(DirectoryState(path: parent, stage: stage)); let row = journal!.directories.count - 1
            try persist()
            // The private same-volume stage has no project-controlled parents.
            // Installing a nested directory still uses kernel rename bounds.
            try checked(mkdirat(store, stage, 0o755), "directory_io")
            let fd = try beneath(store, stage, O_RDONLY | O_DIRECTORY)
            journal!.directories[row].inode = UInt64(try identity(fd).st_ino); try sync(fd); close(fd); try persist()
            try checked(renameatx_np(store, stage, root, parent, UInt32(RENAME_EXCL) | renameBoundary), "directory_conflict")
            try sync(root); try sync(store); journal!.directories[row].state = "installed"; try persist()
        }
    }
    func stage(_ index: Int) throws {
        let change = journal!.files[index].change
        if change.kind == "deleted" { return }
        try rootCurrent()
        let name: String
        if request.version == 2 {
            guard let staged = journal!.files[index].stage, try storeMatches(staged, hash: change.afterHash, inode: nil) else { throw Failure("stage_changed") }
            name = staged
        } else {
            name = ".deepfield-apply-" + UUID().uuidString
            journal!.files[index].stage = name; try persist()
            try durableObject(store, name, Data(base64Encoded: change.afterBase64!)!, mode: mode_t(change.kind == "added" ? 0o644 : change.mode))
        }
        let fd = try beneath(store, name); defer { close(fd) }
        if let group = journal!.files[index].originalGroup { try checked(fchown(fd, uid_t.max, group), "unsupported_metadata") }
        if request.version == 2 || change.kind != "added" {
            let mode = request.version == 2 ? change.afterMode ?? (change.kind == "added" ? 0o644 : change.mode) : change.mode
            try checked(fchmod(fd, mode_t(mode)), "unsupported_metadata")
        }
        try sync(fd, full: true)
        let info = try identity(fd)
        journal!.files[index].candidateInode = UInt64(info.st_ino)
        journal!.files[index].targetMode = info.st_mode & 0o777
        try persist()
    }
    func classifyStatus() -> String {
        guard let journal else { return "unknown" }
        if journal.files.contains(where: { $0.state == "unknown" || $0.state == "intent" }) || journal.directories.contains(where: { $0.state == "unknown" || $0.state == "intent" }) { return "unknown" }
        if journal.files.allSatisfy({ $0.state == "applied" }) { return "applied" }
        if journal.files.contains(where: { $0.state == "applied" }) || journal.directories.contains(where: { $0.state == "installed" }) { return "partial" }
        return "conflict"
    }
    func commit(_ index: Int) throws {
        let row = journal!.files[index]; let change = row.change
        try rootCurrent(); try validateParents(change.path)
        guard try matches(change.path, hash: change.beforeHash, inode: row.originalInode, mode: change.kind == "added" ? nil : change.mode, group: row.originalGroup) else { throw Failure("preflight_conflict") }
        if change.kind != "deleted" { guard try storeMatches(row.stage!, hash: change.afterHash, inode: row.candidateInode) else { throw Failure("stage_changed") } }
        let backup = prefix + "-original-\(index)"
        journal!.files[index].backup = change.kind == "added" ? nil : backup
        journal!.files[index].state = "intent"; try persist()
        try checkpoint("before_commit", index)
        if change.kind == "added" {
            try checked(renameatx_np(store, row.stage!, root, change.path, UInt32(RENAME_EXCL) | renameBoundary), "commit_conflict")
        } else if change.kind == "deleted" {
            try checked(renameatx_np(root, change.path, store, backup, UInt32(RENAME_EXCL) | renameBoundary), "commit_conflict")
        } else {
            try checked(renameatx_np(store, row.stage!, root, change.path, UInt32(RENAME_SWAP) | renameBoundary), "commit_conflict")
        }
        try sync(root); try sync(store)
        try checkpoint("after_commit", index)
        // Kernel beneath/no-follow resolution is not an atomic CAS of ordinary
        // parent inodes. A namespace replacement in the final rename window
        // leaves an unknown outcome; preserve its bytes and never restore into
        // that changed namespace or declare the operation applied.
        try rootCurrent(); try validateParents(change.path)
        // Verify the actual displaced inode, not only the earlier opened file.
        if change.kind == "deleted" {
            guard (try? storeMatches(backup, hash: change.beforeHash, inode: row.originalInode, mode: change.mode, group: row.originalGroup)) == true else {
                // Definite live conflict: exclusive restore cannot clobber a new
                // user file. Interrupted/unknown paths never reach this branch.
                try rootCurrent(); try validateParents(change.path)
                if renameatx_np(store, backup, root, change.path, UInt32(RENAME_EXCL) | renameBoundary) == 0 {
                    try sync(root); try sync(store); journal!.files[index].state = "conflict"
                }
                throw Failure("post_commit_conflict")
            }
        } else if change.kind == "modified" {
            guard (try? storeMatches(row.stage!, hash: change.beforeHash, inode: row.originalInode, mode: change.mode, group: row.originalGroup)) == true else {
                if try matches(change.path, hash: change.afterHash, inode: row.candidateInode) {
                    try rootCurrent(); try validateParents(change.path)
                    try checked(renameatx_np(store, row.stage!, root, change.path, UInt32(RENAME_SWAP) | renameBoundary), "post_commit_conflict")
                    try sync(root); try sync(store)
                    if try storeMatches(row.stage!, hash: change.afterHash, inode: row.candidateInode) {
                        journal!.files[index].state = "conflict"
                    }
                }
                throw Failure("post_commit_conflict")
            }
            try checked(renameatx_np(store, row.stage!, store, backup, UInt32(RENAME_EXCL) | renameBoundary), "backup_move_failed")
            try sync(store)
        }
        guard try matches(change.path, hash: change.afterHash, inode: change.kind == "deleted" ? nil : row.candidateInode, mode: row.targetMode, group: row.originalGroup) else { throw Failure("post_commit_conflict") }
        try rootCurrent(); try validateParents(change.path)
        journal!.files[index].state = "applied"; try persist()
    }
    func inspect() throws {
        guard journal != nil else { return }
        for index in journal!.files.indices {
            let row = journal!.files[index], change = row.change
            guard row.state == "intent" || row.state == "unknown" else { continue }
            do {
                // Hash and candidate inode alone do not identify the approved
                // destination. Recovery also requires the saved parent chain.
                try rootCurrent(); try validateParents(change.path)
                if change.kind == "deleted" {
                    if try matches(change.path, hash: nil), let backup = row.backup, try storeMatches(backup, hash: change.beforeHash, inode: row.originalInode) { journal!.files[index].state = "applied" }
                    else if try matches(change.path, hash: change.beforeHash, inode: row.originalInode) { journal!.files[index].state = "unapplied" }
                    else { journal!.files[index].state = "unknown" }
                } else if let inode = row.candidateInode, try matches(change.path, hash: change.afterHash, inode: inode, mode: row.targetMode, group: row.originalGroup) {
                    if change.kind == "added" { journal!.files[index].state = "applied" }
                    else if let backup = row.backup, (try? storeMatches(backup, hash: change.beforeHash, inode: row.originalInode, mode: change.mode, group: row.originalGroup)) == true { journal!.files[index].state = "applied" }
                    else if let stage = row.stage, (try? storeMatches(stage, hash: change.beforeHash, inode: row.originalInode, mode: change.mode, group: row.originalGroup)) == true {
                        journal!.files[index].state = "applied"
                        journal!.files[index].backup = stage
                    }
                    else { journal!.files[index].state = "unknown" }
                } else if try matches(change.path, hash: change.beforeHash, inode: row.originalInode) { journal!.files[index].state = "unapplied" }
                else { journal!.files[index].state = "unknown" }
                try rootCurrent(); try validateParents(change.path)
            } catch { journal!.files[index].state = "unknown" }
        }
        for index in journal!.directories.indices {
            let row = journal!.directories[index]
            guard row.state == "intent" || row.state == "unknown" else { continue }
            do {
                try rootCurrent(); try validateParents(row.path)
                let fd = try beneath(root, row.path, O_RDONLY | O_DIRECTORY); defer { close(fd) }
                journal!.directories[index].state = UInt64(try identity(fd).st_ino) == row.inode ? "installed" : "unknown"
                try rootCurrent(); try validateParents(row.path)
            } catch {
                do {
                    let fd = try beneath(store, row.stage, O_RDONLY | O_DIRECTORY); defer { close(fd) }
                    journal!.directories[index].state = UInt64(try identity(fd).st_ino) == row.inode ? "unapplied" : "unknown"
                } catch { journal!.directories[index].state = "unknown" }
            }
        }
        journal!.status = classifyStatus(); try persist(); try clearActiveIfKnown()
    }
    func result() throws {
        guard let journal else { throw Failure("journal_invalid") }
        var value: [String: Any] = ["kind":"result", "operationId":journal.operationId, "fingerprint":journal.fingerprint, "revision":journal.revision, "status":journal.status,
            "files":journal.files.map { row -> [String: Any] in
                var file: [String: Any] = ["path":row.change.path, "kind":row.change.kind, "state":row.state]
                if let error = row.error { file["error"] = error }; if let backup = row.backup { file["backup"] = backup }; if let stage = row.stage { file["stage"] = stage }
                if let backup = row.baselineBackup { file["baselineBackup"] = backup }
                return file
            }, "directories":journal.directories.map { ["path":$0.path, "state":$0.state, "stage":$0.stage] }]
        if let error = journal.error { value["error"] = error }; try emit(value)
    }
    func run() throws {
        if let data = try readObject(journalName) {
            journal = try JSONDecoder().decode(Journal.self, from: data)
            guard journal!.fingerprint == request.fingerprint, journal!.operationId == request.operationId,
                  journal!.sourceDevice == request.sourceDevice, journal!.sourceInode == request.sourceInode else { throw Failure("operation_mismatch") }
            if ["applied", "conflict", "partial"].contains(journal!.status) { try clearActiveIfKnown(); try result(); return }
            do { try openRoot(); try inspect() }
            catch { journal!.status = "unknown"; journal!.error = (error as? Failure)?.code ?? "recovery_unknown"; try? persist() }
            try result(); return
        }
        if request.action == "inspect" { try emit(["kind":"result", "status":"not_found"]); return }
        try openRoot(); try setActive()
        let changes = request.changes ?? []
        journal = Journal(version: request.version, operationId: request.operationId, fingerprint: request.fingerprint, revision: request.revision,
            sourcePath: request.sourcePath, sourceDevice: request.sourceDevice, sourceInode: request.sourceInode, files: changes.map { FileState(change: $0) })
        try persist()
        do {
            try validateChanges(changes); try checkSpace(changes)
            if request.version == 2 { try receiveContents(changes) }
            try checkSpace(changes, contentReceived: request.version == 2)
            try preflight(changes)
            for index in changes.indices { try stage(index) }
            try persist(); try checkpoint("preflight")
            for index in changes.indices {
                do { try parents(changes[index].path); try commit(index) }
                catch {
                    let code = (error as? Failure)?.code ?? "apply_io"
                    if journal!.files[index].state != "conflict" { journal!.files[index].state = journal!.files[index].state == "intent" ? "unknown" : "conflict" }
                    journal!.files[index].error = code; throw error
                }
            }
            journal!.status = "applied"; try persist(); try clearActiveIfKnown()
        } catch {
            journal!.error = (error as? Failure)?.code ?? "apply_io"
            journal!.status = classifyStatus()
            do { try persist(); try clearActiveIfKnown() }
            catch { journal!.status = "unknown"; journal!.error = "journal_io" }
        }
        try result()
    }
}

do {
    guard #available(macOS 26.0, *) else { throw Failure("unsupported_platform") }
    if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--probe" {
        try probe(CommandLine.arguments[2])
        print("{\"supported\":true}")
    } else {
        let input = try readFrame(STDIN_FILENO, limit: 16 * legacyFile)
        let request = try JSONDecoder().decode(Request.self, from: input)
        if request.version == 2 && input.count + 1 > maxContentFrame { throw Failure("invalid_request") }
        try ApplyOwner(request).run()
    }
} catch {
    let code = (error as? Failure)?.code ?? "apply_failed"
    print("{\"error\":\"\(code)\"}")
    exit(1)
}
