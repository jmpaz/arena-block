import Foundation
import XCTest
@testable import CaptureCore

private final class ChannelFixtureProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var requested: [Int] = []
    private static var limitedPage: Int?
    private static var invalidPage: Int?

    static func reset(limitedPage: Int? = nil, invalidPage: Int? = nil) {
        lock.lock(); defer { lock.unlock() }
        requested = []; self.limitedPage = limitedPage; self.invalidPage = invalidPage
    }
    static var pages: [Int] {
        lock.lock(); defer { lock.unlock() }; return requested
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let components = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
        let page = Int(components.queryItems?.first(where: { $0.name == "page" })?.value ?? "") ?? 0
        Self.lock.lock()
        Self.requested.append(page)
        let limited = Self.limitedPage == page
        let invalid = Self.invalidPage == page
        Self.lock.unlock()
        let validRequest = components.path == "/v3/users/1/contents" && request.httpMethod == "GET" &&
            components.queryItems?.first(where: { $0.name == "per" })?.value == "30"
        let status = !validRequest ? 400 : limited ? 429 : 200
        let headers = limited ? ["Retry-After": "3600"] : ["Content-Type": "application/json"]
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        let first = (page - 1) * 30 + 1
        let channels: [[String: Any]] = page > 0 && page <= 18 ? (first..<(first + 30)).map { id in
            ["id": id, "title": id == 540 ? "Singular distant archive" : "Channel \(id)",
             "slug": "channel-\(id)", "visibility": "private",
             "owner": ["id": 1, "name": "Example", "slug": "example", "type": "User"]]
        } : []
        let next: Any = invalid ? page : page < 18 ? page + 1 : NSNull()
        let body: [String: Any] = ["data": channels, "meta": ["has_more_pages": page < 18, "next_page": next]]
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() { }
}

final class ChannelIndexNetworkTests: XCTestCase {
    private let fixedNow = Date(timeIntervalSince1970: 10_000)
    @MainActor private func fixture() throws -> (URL, CaptureStore, URLSession, ArenaAPI) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = try CaptureStore(url: root.appendingPathComponent("index.sqlite"))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ChannelFixtureProtocol.self]
        let session = URLSession(configuration: configuration)
        return (root, store, session, ArenaAPI(token: "fixture-only", session: session))
    }

    @MainActor func testPickerLoopPaginatesAndSearchesAllReceivedChannels() async throws {
        ChannelFixtureProtocol.reset()
        let (root, store, session, api) = try fixture()
        defer { session.invalidateAndCancel(); try? FileManager.default.removeItem(at: root) }
        var waits = 0
        var displayed: [Channel] = []
        try await ChannelIndex.sync(accountID: 1, store: store, fetch: { try await api.channels(accountID: 1, page: $0) },
                                    wait: { waits += 1 }, now: { self.fixedNow }, onPage: { displayed = $0 })
        XCTAssertEqual(ChannelFixtureProtocol.pages, Array(1...18))
        XCTAssertEqual(waits, 17)
        XCTAssertEqual(displayed.count, 540)
        XCTAssertEqual(ChannelSearch.Index(displayed).matches(query: "singular distant archive").map(\.id), [540])
        XCTAssertEqual(try ChannelIndex.progress(accountID: 1, store: store)?.completedAt, fixedNow)
        try await ChannelIndex.sync(accountID: 1, store: store, fetch: { try await api.channels(accountID: 1, page: $0) }, now: { self.fixedNow })
        XCTAssertEqual(ChannelFixtureProtocol.pages, Array(1...18), "Reopening a fresh index must not fetch again")
    }

    @MainActor func testInterruptionReopensAndResumesFromCommittedPage() async throws {
        ChannelFixtureProtocol.reset()
        let (root, store, session, api) = try fixture()
        defer { session.invalidateAndCancel(); try? FileManager.default.removeItem(at: root) }
        var waits = 0
        do {
            try await ChannelIndex.sync(accountID: 1, store: store, fetch: { try await api.channels(accountID: 1, page: $0) }, wait: {
                waits += 1
                if waits == 2 { throw CancellationError() }
            }, now: { self.fixedNow })
            XCTFail("Expected interruption")
        } catch is CancellationError { }
        let reopened = try CaptureStore(url: root.appendingPathComponent("index.sqlite"))
        XCTAssertEqual(try ChannelIndex.load(accountID: 1, store: reopened).count, 60)
        XCTAssertEqual(try ChannelIndex.progress(accountID: 1, store: reopened)?.nextPage, 3)
        try await ChannelIndex.sync(accountID: 1, store: reopened, fetch: { try await api.channels(accountID: 1, page: $0) }, wait: {}, now: { self.fixedNow })
        XCTAssertEqual(ChannelFixtureProtocol.pages, Array(1...18))
        XCTAssertEqual(try ChannelIndex.load(accountID: 1, store: reopened).count, 540)
    }

    @MainActor func testCancellationAfterResponseDoesNotCommitPage() async throws {
        ChannelFixtureProtocol.reset()
        let (root, store, session, api) = try fixture()
        defer { session.invalidateAndCancel(); try? FileManager.default.removeItem(at: root) }
        let task = Task { @MainActor in
            try await ChannelIndex.sync(accountID: 1, store: store, fetch: { page in
                let response = try await api.channels(accountID: 1, page: page)
                withUnsafeCurrentTask { $0?.cancel() }
                return response
            }, wait: {}, now: { self.fixedNow })
        }
        do { try await task.value; XCTFail("Expected cancellation") }
        catch is CancellationError { }
        XCTAssertEqual(ChannelFixtureProtocol.pages, [1])
        XCTAssertTrue(try ChannelIndex.load(accountID: 1, store: store).isEmpty)
        XCTAssertNil(try ChannelIndex.progress(accountID: 1, store: store))
    }

    @MainActor func testRateLimitStopsAndPreservesCheckpointWithoutAnotherRequest() async throws {
        ChannelFixtureProtocol.reset(limitedPage: 2)
        let (root, store, session, api) = try fixture()
        defer { session.invalidateAndCancel(); try? FileManager.default.removeItem(at: root) }
        for _ in 0..<2 {
            do {
                try await ChannelIndex.sync(accountID: 1, store: store, fetch: { try await api.channels(accountID: 1, page: $0) }, wait: {}, now: { self.fixedNow })
                XCTFail("Expected rate limit")
            } catch let error as CaptureError {
                guard case .rateLimited = error else { return XCTFail("Expected rate limit, got \(error)") }
            }
        }
        XCTAssertEqual(ChannelFixtureProtocol.pages, [1, 2])
        XCTAssertEqual(try ChannelIndex.progress(accountID: 1, store: store)?.nextPage, 2)
        XCTAssertEqual(try ChannelIndex.load(accountID: 1, store: store).count, 30)
    }

    @MainActor func testInvalidPaginationDoesNotCommitBadPage() async throws {
        ChannelFixtureProtocol.reset(invalidPage: 2)
        let (root, store, session, api) = try fixture()
        defer { session.invalidateAndCancel(); try? FileManager.default.removeItem(at: root) }
        do {
            try await ChannelIndex.sync(accountID: 1, store: store, fetch: { try await api.channels(accountID: 1, page: $0) }, wait: {}, now: { self.fixedNow })
            XCTFail("Expected invalid pagination failure")
        } catch let error as CaptureError {
            guard case .message = error else { return XCTFail("Expected pagination error") }
        }
        XCTAssertEqual(ChannelFixtureProtocol.pages, [1, 2])
        XCTAssertEqual(try ChannelIndex.progress(accountID: 1, store: store)?.nextPage, 2)
        XCTAssertEqual(try ChannelIndex.load(accountID: 1, store: store).count, 30)
    }
}
