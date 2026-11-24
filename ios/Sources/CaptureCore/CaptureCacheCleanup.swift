import Darwin
import Foundation
import SQLite3

/// Reclaims recognized generated files from current and older builds.
public enum CaptureCacheCleanup {
    public struct Result: Sendable {
        public var removedBytes: Int64 = 0
        public var failedRemovals = 0
    }

    private struct Candidate {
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

    private static func candidates(in container: URL, cutoff: Date) throws -> [Candidate] {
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

    private static func clearUnreferenced(_ candidates: [Candidate], in container: URL) throws -> Result {
        let database = container.appendingPathComponent("capture.sqlite")
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        let unavailable = CaptureError.message("Capture couldn’t check which files are still in use. Try again later.")
        guard sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              let db else { throw unavailable }
        sqlite3_busy_timeout(db, 250)
        // A writer cannot publish a new reference between our read and removal.
        // Each renderer also has a delivery record before it starts writing.
        guard sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK else { throw unavailable }
        defer { sqlite3_exec(db, "ROLLBACK", nil, nil, nil) }

        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        guard sqlite3_prepare_v2(db, "SELECT kind,id,value FROM records", -1, &query, nil) == SQLITE_OK else { throw unavailable }

        var references = Set<String>()
        var producers = Set<String>()
        let candidateIDs = Set(candidates.map(\.fileID) + candidates.compactMap(\.attemptID))
        func visit(_ value: Any) {
            if let text = value as? String {
                let decoded = text.contains("%") ? text.removingPercentEncoding ?? text : text
                for match in uuidPattern.matches(in: decoded, range: NSRange(decoded.startIndex..., in: decoded)) {
                    if let range = Range(match.range, in: decoded) {
                        let id = decoded[range].uppercased()
                        if candidateIDs.contains(id) { references.insert(id) }
                    }
                }
            } else if let dictionary = value as? [String: Any] {
                dictionary.values.forEach(visit)
            } else if let array = value as? [Any] {
                array.forEach(visit)
            }
        }

        let started = ProcessInfo.processInfo.systemUptime
        var records = 0
        var totalBytes = 0
        var status = sqlite3_step(query)
        while status == SQLITE_ROW {
            try Task.checkCancellation()
            records += 1
            let count = Int(sqlite3_column_bytes(query, 2))
            guard records <= 50_000, count > 0, count <= 256_000_000 - totalBytes,
                  ProcessInfo.processInfo.systemUptime - started < 2,
                  let kind = sqlite3_column_text(query, 0), let id = sqlite3_column_text(query, 1),
                  let bytes = sqlite3_column_blob(query, 2),
                  let record = try? JSONSerialization.jsonObject(with: Data(bytes: bytes, count: count), options: .fragmentsAllowed) else { throw unavailable }
            totalBytes += count
            let recordKind = String(cString: kind)
            if producerKinds.contains(recordKind) { producers.insert(String(cString: id).uppercased()) }
            if recordKind == "deliveryTransfer" {
                guard let transfer = record as? [String: Any], let owner = transfer["captureID"] as? String,
                      let captureID = UUID(uuidString: owner) else { throw unavailable }
                producers.insert(captureID.uuidString)
            }
            visit(record)
            status = sqlite3_step(query)
        }
        guard status == SQLITE_DONE else { throw unavailable }

        var result = Result()
        for candidate in candidates {
            try Task.checkCancellation()
            if references.contains(candidate.fileID)
                || candidate.attemptID.map(references.contains) == true
                || candidate.draftID.map(producers.contains) == true { continue }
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
}
