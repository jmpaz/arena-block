import Darwin
import Foundation
import SQLite3

/// Reclaims recognized generated files from current and older builds.
public enum CaptureCacheCleanup {
    public struct Result: Sendable {
        public var removedBytes: Int64 = 0
        public var failedRemovals = 0
        public var checkedRecords = 0
    }

    struct Candidate {
        let file: URL
        let bytes: Int64
        let fileID: String
        let attemptID: String?
        let draftID: String?
    }

    private static let directoryKeys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
    private static let fileKeys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey]
    private static let uuidPattern = try! NSRegularExpression(pattern: "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
    private static let mediaExtensions: Set<String> = ["image", "jpg", "jpeg", "mp4", "m4a", "mp3", "audio", "wav", "aac", "ogg", "flac", "webm"]
    private static let producerKinds: Set<String> = ["delivery", "canceledDelivery", "prepared"]

    public static func clean(container: URL, manually: Bool, now: Date = Date()) throws -> Result {
        // The launch of a fresh app or extension can overlap a previous
        // process. Leave recently generated files time to be journaled.
        let cutoff = now.addingTimeInterval(manually ? -3_600 : -86_400)
        let candidates = try candidates(in: container, cutoff: cutoff)
        var result = Result()
        if !candidates.isEmpty {
            result = try clearUnreferenced(candidates, in: container)
        }
        try Task.checkCancellation()
        result.removedBytes += NativeMediaWorkspace.prune(container: container, now: now,
            maximumAge: manually ? 0 : 3_600, maximumBytes: manually ? 0 : 10_000_000)
        return result
    }

    static func candidates(in container: URL, cutoff: Date) throws -> [Candidate] {
        let fm = FileManager.default
        func children(_ root: URL, keys: Set<URLResourceKey>) throws -> [URL] {
            try Task.checkCancellation()
            guard fm.fileExists(atPath: root.path) else { return [] }
            let values = try root.resourceValues(forKeys: directoryKeys)
            guard values.isDirectory == true, values.isSymbolicLink == false else { return [] }
            return try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys), options: [.skipsHiddenFiles])
        }
        func uuid(_ name: String) -> String? { UUID(uuidString: name)?.uuidString }
        func candidate(_ file: URL, extensions: Set<String>, attemptID: String? = nil, draftID: String? = nil) throws -> Candidate? {
            guard let fileID = uuid(file.deletingPathExtension().lastPathComponent),
                  extensions.contains(file.pathExtension.lowercased()) else { return nil }
            let values = try file.resourceValues(forKeys: fileKeys)
            guard values.isRegularFile == true, values.isSymbolicLink == false,
                  let date = values.contentModificationDate, date <= cutoff, let bytes = values.fileSize else { return nil }
            return .init(file: file, bytes: Int64(bytes), fileID: fileID, attemptID: attemptID, draftID: draftID)
        }

        var result = try children(container.appendingPathComponent("previews"), keys: fileKeys)
            .compactMap { try candidate($0, extensions: ["jpg", "pdf"]) }
        for name in ["renders", "composition-previews"] {
            for draft in try children(container.appendingPathComponent(name), keys: directoryKeys) {
                guard let draftID = uuid(draft.lastPathComponent) else { continue }
                for attempt in try children(draft, keys: directoryKeys) {
                    guard let attemptID = uuid(attempt.lastPathComponent) else { continue }
                    result += try children(attempt, keys: fileKeys).compactMap {
                        try candidate($0, extensions: mediaExtensions, attemptID: attemptID, draftID: draftID)
                    }
                }
            }
        }
        return result
    }

    private enum InventoryFailure: LocalizedError {
        case unavailable, busy, changed, incomplete, transferOwner

        var errorDescription: String? {
            let reason: String
            switch self {
            case .unavailable: reason = "Capture couldn’t open its saved records."
            case .busy: reason = "Capture’s saved records are busy."
            case .changed: reason = "Capture’s saved records changed during the check."
            case .incomplete: reason = "Capture couldn’t finish checking its saved records."
            case .transferOwner: reason = "Capture couldn’t identify a saved transfer."
            }
            return reason + " No cached files were removed. Try again later."
        }
    }

    private static func clearUnreferenced(_ candidates: [Candidate], in container: URL) throws -> Result {
        let database = container.appendingPathComponent("capture.sqlite")
        var connection: OpaquePointer?
        defer { sqlite3_close(connection) }
        guard sqlite3_open_v2(database.path, &connection, SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              let db = connection else { throw InventoryFailure.unavailable }
        sqlite3_busy_timeout(db, 750)

        // Read a consistent snapshot without excluding writers. Before unlinking
        // anything, reserve the write lock and verify that no other connection
        // committed changes on this connection's data_version clock.
        for _ in 0..<2 {
            try Task.checkCancellation()
            if let result = try clearIfUnchanged(candidates, db: db) { return result }
        }
        throw InventoryFailure.changed
    }

    private static func revision(_ db: OpaquePointer) throws -> Int32 {
        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        guard sqlite3_prepare_v2(db, "PRAGMA data_version", -1, &query, nil) == SQLITE_OK,
              sqlite3_step(query) == SQLITE_ROW else { throw InventoryFailure.unavailable }
        return sqlite3_column_int(query, 0)
    }

    private static func clearIfUnchanged(_ candidates: [Candidate], db: OpaquePointer) throws -> Result? {
        let startRevision = try revision(db)
        let inventory = try readInventory(candidates, db: db)
        let lock = sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil)
        if lock == SQLITE_BUSY || lock == SQLITE_LOCKED { throw InventoryFailure.busy }
        guard lock == SQLITE_OK else { throw InventoryFailure.unavailable }
        defer { sqlite3_exec(db, "ROLLBACK", nil, nil, nil) }
        guard try revision(db) == startRevision else { return nil }
        var result = Result(checkedRecords: inventory.records)
        for candidate in candidates {
            try Task.checkCancellation()
            if inventory.references(candidate) || inventory.hasProducer(candidate) { continue }
            do {
                try FileManager.default.removeItem(at: candidate.file)
                result.removedBytes += candidate.bytes
                if candidate.attemptID != nil {
                    let attempt = candidate.file.deletingLastPathComponent()
                    _ = rmdir(attempt.path)
                    _ = rmdir(attempt.deletingLastPathComponent().path)
                }
            } catch let error as CocoaError where error.code == .fileNoSuchFile {
                // A completed save may already have released its output.
            } catch { result.failedRemovals += 1 }
        }
        return result
    }

    struct Inventory {
        var referenced: Set<String>
        var pending: Set<String>
        var producers: Set<String>
        var transfers: Set<String>
        var records: Int

        func references(_ candidate: Candidate) -> Bool {
            referenced.contains(candidate.fileID) || candidate.attemptID.map(referenced.contains) == true
        }
        func hasProducer(_ candidate: Candidate) -> Bool {
            candidate.draftID.map(producers.contains) == true
        }
        func hasPendingReference(_ candidate: Candidate) -> Bool {
            pending.contains(candidate.fileID) || candidate.attemptID.map(pending.contains) == true
        }
    }

    static func withReadOnlyInventory<T>(container: URL, candidates: [Candidate], _ classify: (Inventory) throws -> T) throws -> (T, stable: Bool) {
        var connection: OpaquePointer?
        defer { sqlite3_close(connection) }
        let path = container.appendingPathComponent("capture.sqlite").path
        guard sqlite3_open_v2(path, &connection, SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              let db = connection else { throw InventoryFailure.unavailable }
        sqlite3_busy_timeout(db, 750)
        let startRevision = try revision(db)
        let inventory = try readInventory(candidates, db: db, projectPending: true)
        let classified = try classify(inventory)
        return (classified, try revision(db) == startRevision)
    }

    private static func readInventory(_ candidates: [Candidate], db: OpaquePointer, projectPending: Bool = false) throws -> Inventory {
        guard sqlite3_exec(db, "BEGIN", nil, nil, nil) == SQLITE_OK else { throw InventoryFailure.unavailable }
        defer { sqlite3_exec(db, "ROLLBACK", nil, nil, nil) }
        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        guard sqlite3_prepare_v2(db, "SELECT kind,id,value FROM records", -1, &query, nil) == SQLITE_OK else {
            throw InventoryFailure.unavailable
        }

        var references = Set<String>()
        var pending = Set<String>()
        var producers = Set<String>()
        var transfers = Set<String>()
        let candidateIDs = Set(candidates.map(\.fileID) + candidates.compactMap(\.attemptID))
        let candidateDrafts = Set(candidates.compactMap(\.draftID))
        func visit(_ value: Any, inUse: Bool) {
            if let text = value as? String {
                guard text.utf8.count >= 36, text.contains("-") || text.contains("%") else { return }
                let decoded = text.contains("%") ? text.removingPercentEncoding ?? text : text
                uuidPattern.enumerateMatches(in: decoded, range: NSRange(decoded.startIndex..., in: decoded)) { match, _, _ in
                    if let match, let range = Range(match.range, in: decoded) {
                        let id = decoded[range].uppercased()
                        if candidateIDs.contains(id) {
                            references.insert(id)
                            if inUse { pending.insert(id) }
                        }
                    }
                }
            } else if let dictionary = value as? [String: Any] {
                for (key, value) in dictionary {
                    visit(key, inUse: inUse)
                    visit(value, inUse: inUse)
                }
            } else if let array = value as? [Any] {
                for item in array { visit(item, inUse: inUse) }
            }
        }

        var records = 0
        var status = sqlite3_step(query)
        while status == SQLITE_ROW {
            try Task.checkCancellation()
            // The journal can be much larger than available memory. Each
            // iteration retains one row and adds only matching candidate IDs.
            try autoreleasepool {
                let count = Int(sqlite3_column_bytes(query, 2))
                guard count > 0, count <= 256_000_000,
                      let kind = sqlite3_column_text(query, 0), let id = sqlite3_column_text(query, 1),
                      let bytes = sqlite3_column_blob(query, 2),
                      let record = try? JSONSerialization.jsonObject(with: Data(bytes: bytes, count: count), options: .fragmentsAllowed) else {
                    throw InventoryFailure.incomplete
                }
                let recordKind = String(cString: kind)
                if producerKinds.contains(recordKind) {
                    let draftID = String(cString: id).uppercased()
                    if candidateDrafts.contains(draftID) { producers.insert(draftID) }
                }
                if recordKind == "deliveryTransfer" {
                    guard let transfer = record as? [String: Any], let owner = transfer["captureID"] as? String,
                          let captureID = UUID(uuidString: owner) else { throw InventoryFailure.transferOwner }
                    if candidateDrafts.contains(captureID.uuidString) { producers.insert(captureID.uuidString) }
                    if projectPending, let transferID = UUID(uuidString: String(cString: id)) {
                        transfers.insert(transferID.uuidString)
                    }
                }
                let fields = projectPending ? record as? [String: Any] : nil
                let draftInUse = recordKind == "deletedDraft" || (recordKind == "draft" && fields?["phase"] as? String != "saved")
                let inUse = projectPending && (draftInUse || producerKinds.contains(recordKind) || recordKind == "deliveryTransfer")
                visit(record, inUse: inUse)
            }
            records += 1
            status = sqlite3_step(query)
        }
        guard status == SQLITE_DONE else { throw InventoryFailure.incomplete }
        return Inventory(referenced: references, pending: pending, producers: producers, transfers: transfers, records: records)
    }
}
