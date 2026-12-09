import Foundation
import XCTest
@testable import CaptureCore

final class ChannelIndexTests: XCTestCase {
    @MainActor func testNonPremiumIndexRetainsAndSearchesEveryReceivedPageAfterReopening() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try CaptureStore(url: root.appendingPathComponent("index.sqlite"))
        let account = try JSONDecoder().decode(Account.self, from: Data(#"{"id":1,"name":"Example","slug":"example","tier":"free"}"#.utf8))
        XCTAssertFalse(account.supportsSearch)
        let channels = (1...540).map { id in
            Channel(id: id, title: id == 1 ? "Unique faraway destination" : id == 540 ? "Singular distant archive" : "Channel \(id)", slug: "channel-\(id)", visibility: "private", owner: Owner(id: 1, name: "Example", slug: "example", type: "User"))
        }
        for start in stride(from: 0, to: channels.count, by: 30) {
            let next = start + 30 < channels.count ? start / 30 + 2 : nil
            let progress = ChannelIndex.Progress(nextPage: next, startedAt: Date(timeIntervalSince1970: 1), completedAt: next == nil ? Date(timeIntervalSince1970: 2) : nil)
            try ChannelIndex.recordPage(Array(channels[start..<min(start + 30, channels.count)]), accountID: account.id, store: store, progress: progress)
        }
        let reopened = try CaptureStore(url: root.appendingPathComponent("index.sqlite"))
        let retained = try ChannelIndex.load(accountID: account.id, store: reopened)
        XCTAssertEqual(retained.count, 540)
        XCTAssertEqual(try ChannelIndex.progress(accountID: account.id, store: reopened)?.completedAt, Date(timeIntervalSince1970: 2))
        XCTAssertTrue(try ChannelIndex.load(accountID: 2, store: reopened).isEmpty)
        XCTAssertEqual(ChannelSearch.Index(retained).matches(query: "unique faraway destination").map(\.id), [1])
        XCTAssertEqual(ChannelSearch.Index(retained).matches(query: "singular distant archive").map(\.id), [540])
    }
}
