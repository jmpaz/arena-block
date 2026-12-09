import Foundation

/// Account-scoped retained channel metadata used by the picker, including offline search.
@MainActor public enum ChannelIndex {
    public struct Progress: Codable, Equatable {
        public var nextPage: Int?
        public var startedAt: Date
        public var completedAt: Date?
        public init(nextPage: Int?, startedAt: Date, completedAt: Date?) {
            self.nextPage = nextPage; self.startedAt = startedAt; self.completedAt = completedAt
        }
    }

    /// The picker uses this loop with ArenaAPI. Injected timing and transport
    /// let receiving tests exercise the same checkpoints without a live account.
    public static func sync(
        accountID: Int, store: CaptureStore,
        fetch: (Int) async throws -> Page<Channel>,
        wait: () async throws -> Void = { try await Task.sleep(for: .seconds(1)) },
        now: () -> Date = Date.init,
        isCurrent: () -> Bool = { true },
        onStart: () -> Void = {},
        onPage: ([Channel]) -> Void = { _ in }
    ) async throws {
        let previous = try progress(accountID: accountID, store: store)
        let currentTime = now()
        if let completed = previous?.completedAt, currentTime.timeIntervalSince(completed) < 86400 { return }
        let resumable = previous?.completedAt == nil && currentTime.timeIntervalSince(previous?.startedAt ?? .distantPast) < 86400
        let startedAt = resumable ? previous!.startedAt : currentTime
        var page = resumable ? (previous?.nextPage ?? 1) : 1
        onStart()
        while true {
            try Task.checkCancellation()
            let result = try await fetch(page)
            try Task.checkCancellation()
            guard isCurrent() else { return }
            let next = result.meta.hasMorePages ? result.meta.nextPage : nil
            if result.meta.hasMorePages && (next == nil || next! <= page) {
                throw CaptureError.message("Are.na returned incomplete channel pagination.")
            }
            let checkpoint = Progress(nextPage: next, startedAt: startedAt, completedAt: next == nil ? now() : nil)
            try recordPage(result.data, accountID: accountID, store: store, progress: checkpoint)
            onPage(try load(accountID: accountID, store: store))
            guard let next else { return }
            page = next
            try await wait()
        }
    }

    public static func progress(accountID: Int, store: CaptureStore) throws -> Progress? {
        try store.value(Progress.self, account: accountID, kind: "channelIndex", id: "progress")
    }

    public static func recordPage(_ channels: [Channel], accountID: Int, store: CaptureStore, progress: Progress) throws {
        try store.transaction {
            try remember(channels, accountID: accountID, store: store)
            try store.save(progress, account: accountID, kind: "channelIndex", id: "progress")
        }
    }

    public static func load(accountID: Int, store: CaptureStore) throws -> [Channel] {
        try store.values(Channel.self, account: accountID, kind: "channel", limit: Int(Int32.max))
    }

    public static func remember(_ channels: [Channel], accountID: Int, store: CaptureStore) throws {
        try store.transaction {
            for channel in channels {
                try store.save(channel, account: accountID, kind: "channel", id: String(channel.id))
            }
        }
    }
}
