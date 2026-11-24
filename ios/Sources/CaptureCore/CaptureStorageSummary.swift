import Darwin
import Foundation

/// A read-only observation of the main and shared containers. File identifiers
/// and journal records are used only in memory and never leave this API.
public enum CaptureStorageSummary {
    public enum Category: String, CaseIterable, Codable, Sendable {
        case eligibleCache, leasedCache, recentCache, retainedMedia, draftOrTransfer, database, systemOther, unclassified
    }

    public struct Bucket: Codable, Sendable {
        public var files = 0
        public var logicalBytes: Int64 = 0
        public var allocatedBytes: Int64 = 0

        fileprivate mutating func add(_ stat: stat) {
            files += 1
            logicalBytes += Int64(stat.st_size)
            allocatedBytes += Int64(stat.st_blocks) * 512
        }
    }

    public enum JournalStatus: String, Codable, Sendable { case complete, changed, unreadable, unknownPaths }
    public struct Report: Codable, Sendable {
        public var buckets: [String: Bucket]
        public var journal: JournalStatus
        public var checkedRecords: Int?
        public var unreadablePaths: Int
        public var systemTransfersUnknown = true

        public var total: Bucket {
            buckets.values.reduce(into: Bucket()) { result, value in
                result.files += value.files
                result.logicalBytes += value.logicalBytes
                result.allocatedBytes += value.allocatedBytes
            }
        }
        public func bucket(_ category: Category) -> Bucket { buckets[category.rawValue] ?? Bucket() }
    }

    private struct Identity: Hashable { let device: dev_t; let inode: ino_t }
    private struct Observed {
        let size: stat
        var classWithJournal: Category
        var classWithoutJournal: Category
    }
    private struct Observation {
        var entries: [Identity: Observed] = [:]
        var unreadable = 0
    }

    private static func pathKey(_ url: URL) -> String {
        let path = url.standardizedFileURL.path
        // Foundation's enumeration can return /private/var for a /var root.
        if path.hasPrefix("/private/var/") || path.hasPrefix("/private/tmp/") {
            return String(path.dropFirst("/private".count))
        }
        return path
    }

    public static func collect(main: URL, shared: URL, now: Date = Date()) throws -> Report {
        let main = main.resolvingSymlinksInPath()
        let shared = shared.resolvingSymlinksInPath()
        var status: JournalStatus = .unreadable
        var checkedRecords: Int?
        let observation: Observation
        do {
            let candidates = try CaptureCacheCleanup.candidates(in: shared, cutoff: .distantFuture)
            let byPath = Dictionary(uniqueKeysWithValues: candidates.map { (pathKey($0.file), $0) })
            let (result, stable) = try CaptureCacheCleanup.withReadOnlyInventory(container: shared, candidates: candidates) { inventory in
                checkedRecords = inventory.records
                return try measure(main: main, shared: shared, candidates: byPath, inventory: inventory, now: now)
            }
            observation = result
            status = stable ? (observation.unreadable > 0 ? .unknownPaths : .complete) : .changed
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            observation = try measure(main: main, shared: shared, candidates: [:], inventory: nil, now: now)
        }
        var buckets: [String: Bucket] = [:]
        for entry in observation.entries.values {
            let category = (status == .complete || status == .unknownPaths) ? entry.classWithJournal : entry.classWithoutJournal
            buckets[category.rawValue, default: Bucket()].add(entry.size)
        }
        return .init(buckets: buckets, journal: status, checkedRecords: checkedRecords, unreadablePaths: observation.unreadable)
    }

    private static func measure(main: URL, shared: URL, candidates: [String: CaptureCacheCleanup.Candidate],
                                inventory: CaptureCacheCleanup.Inventory?, now: Date) throws -> Observation {
        var observation = Observation()
        // Simulator fixtures can nest the shared data inside the main container.
        // Skip that subtree in the main pass and count each device/inode once.
        let sharedKey = pathKey(shared)
        let roots = pathKey(main) == sharedKey ? [shared] : [main, shared]
        var workspaceStates: [String: NativeMediaWorkspace.ReadOnlyState] = [:]
        for root in roots {
            let rootKey = pathKey(root)
            let isShared = rootKey == sharedKey
            var errors = 0
            guard let walker = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil, options: [],
                errorHandler: { _, _ in errors += 1; return true }) else {
                observation.unreadable += 1
                continue
            }
            let prefix = rootKey + "/"
            for case let file as URL in walker {
                try Task.checkCancellation()
                let key = pathKey(file)
                if !isShared && key == sharedKey { walker.skipDescendants(); continue }
                guard key.hasPrefix(prefix) else { observation.unreadable += 1; continue }
                var size = stat()
                guard lstat(file.path, &size) == 0 else { observation.unreadable += 1; continue }
                let fileType = size.st_mode & S_IFMT
                if fileType == S_IFDIR { continue }
                guard fileType == S_IFREG else {
                    observation.unreadable += 1
                    walker.skipDescendants()
                    continue
                }
                let parts = key.dropFirst(prefix.count).split(separator: "/")
                let folder = parts.first.map(String.init) ?? ""
                let category: Category
                let uncertain: Category
                if isShared && ["capture.sqlite", "capture.sqlite-wal", "capture.sqlite-shm", "capture.sqlite-journal"].contains(folder) {
                    category = .database; uncertain = .database
                } else if isShared && ["originals", "recordings"].contains(folder) {
                    category = .retainedMedia; uncertain = .retainedMedia
                } else if isShared && folder == NativeMediaWorkspace.directoryName, parts.count == 3 {
                    let workspace = shared.appendingPathComponent(NativeMediaWorkspace.directoryName)
                        .appendingPathComponent(String(parts[1]))
                    let state: NativeMediaWorkspace.ReadOnlyState
                    if let known = workspaceStates[workspace.path] { state = known }
                    else {
                        state = NativeMediaWorkspace.readOnlyState(workspace, container: shared, now: now)
                        workspaceStates[workspace.path] = state
                    }
                    switch state {
                    case .leased: category = .leasedCache
                    case .idle: category = .eligibleCache
                    case .unknown: category = .unclassified
                    }
                    uncertain = category
                } else if isShared && ["renders", "previews", "composition-previews"].contains(folder),
                          let candidate = candidates[key], let inventory {
                    if inventory.hasProducer(candidate) || inventory.hasPendingReference(candidate) { category = .draftOrTransfer }
                    else if inventory.references(candidate) { category = .retainedMedia }
                    else {
                        let modified = Date(timeIntervalSince1970: Double(size.st_mtimespec.tv_sec) + Double(size.st_mtimespec.tv_nsec) / 1e9)
                        category = now.timeIntervalSince(modified) >= 3_600 ? .eligibleCache : .recentCache
                    }
                    uncertain = .unclassified
                } else if isShared && folder == "delivery", parts.count == 2,
                          let name = parts.last,
                          let transferID = UUID(uuidString: String(name.prefix(36))),
                          [".request.json", ".response.json"].contains(String(name.dropFirst(36))),
                          inventory?.transfers.contains(transferID.uuidString) == true {
                    category = .draftOrTransfer; uncertain = .unclassified
                } else if ["renders", "previews", "composition-previews", NativeMediaWorkspace.directoryName, "delivery"].contains(folder)
                            || key.dropFirst(prefix.count).hasPrefix("Library/Caches/com.apple.nsurlsessiond/") {
                    // A filename alone cannot establish the owner or state of a system upload.
                    category = .unclassified; uncertain = .unclassified
                } else {
                    category = .systemOther; uncertain = .systemOther
                }

                let identity = Identity(device: size.st_dev, inode: size.st_ino)
                if var previous = observation.entries[identity] {
                    if previous.classWithJournal != category { previous.classWithJournal = .unclassified }
                    if previous.classWithoutJournal != uncertain { previous.classWithoutJournal = .unclassified }
                    if previous.size.st_size != size.st_size || previous.size.st_blocks != size.st_blocks {
                        previous.classWithJournal = .unclassified
                        previous.classWithoutJournal = .unclassified
                        observation.unreadable += 1
                    }
                    observation.entries[identity] = previous
                } else {
                    observation.entries[identity] = .init(size: size, classWithJournal: category, classWithoutJournal: uncertain)
                }
            }
            observation.unreadable += errors
        }
        return observation
    }
}
