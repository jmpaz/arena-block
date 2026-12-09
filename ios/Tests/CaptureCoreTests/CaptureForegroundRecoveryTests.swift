import Foundation
import XCTest
@testable import CaptureCore
@testable import CaptureUI

final class CaptureForegroundRecoveryTests: XCTestCase {
    @MainActor func testShareForegroundCannotPauseALiveMainApplicationClaim() throws {
        try fixture { main, store, root in
            let job = try seed(store, stage: .provenanceRead, receipt: UUID())
            XCTAssertTrue(try main.beginContinued(job.id, receiptID: job.receiptID))
            let sharedStore = try CaptureStore(url: root.appendingPathComponent("capture.sqlite"))
            let share = try CaptureDelivery(store: sharedStore, credentials: CredentialStore(accessGroup: nil), directory: root.appendingPathComponent("delivery"), group: "fixture", identifier: "fixture.share", ingestBase: nil)
            XCTAssertEqual(try share.prepareForeground(isMainApplication: false), [])
            let retained = try XCTUnwrap(sharedStore.value(DeliveryJob.self, account: 0, kind: "delivery", id: job.id.uuidString))
            XCTAssertNil(retained.stopRequestedAt)
            XCTAssertNotNil(retained.continuedRequestedAt)
            XCTAssertEqual(retained.receiptID, job.receiptID)
            XCTAssertEqual(try main.prepareForeground(isMainApplication: true), [])
        }
    }

    @MainActor func testForegroundFencesUnclaimedCurrentAndLegacyReceiptsButRetainsReadback() throws {
        try fixture { delivery, store, _ in
            for receipt in [nil, UUID()] as [UUID?] {
                var job = try seed(store, stage: .provenanceRead, receipt: receipt)
                job.continuedRequestedAt = Date().addingTimeInterval(-86_400)
                try store.save(job, account: 0, kind: "delivery", id: job.id.uuidString)
                XCTAssertTrue(try delivery.pauseUnclaimedContinued().contains(job.id))
                let fenced = try XCTUnwrap(store.value(DeliveryJob.self, account: 0, kind: "delivery", id: job.id.uuidString))
                XCTAssertNotNil(fenced.stopRequestedAt)
                XCTAssertNil(fenced.continuedRequestedAt)
                XCTAssertEqual(fenced.interruption?.reason, .executionClaimLost)
                XCTAssertEqual(fenced.receiptID, receipt)
                XCTAssertEqual(fenced.stage, .provenanceRead)
                XCTAssertEqual(try delivery.request(fenced, token: "fixture").request.httpMethod, "GET")
            }
            XCTAssertEqual(try delivery.pauseUnclaimedContinued(), [])
        }
    }

    @MainActor func testForegroundKeepsTheExactLiveClaimAndCanceledTombstone() throws {
        try fixture { delivery, store, _ in
            let owned = try seed(store, stage: .provenanceRead, receipt: UUID())
            XCTAssertTrue(try delivery.beginContinued(owned.id, receiptID: owned.receiptID))
            let canceled = try seed(store, stage: .provenanceRead, receipt: UUID())
            try delivery.cancel(canceled.id, accountID: 42)
            XCTAssertEqual(try delivery.pauseUnclaimedContinued(), [])
            XCTAssertNil(try store.value(DeliveryJob.self, account: 0, kind: "delivery", id: owned.id.uuidString)?.stopRequestedAt)
            XCTAssertNotNil(try store.value(DeliveryJob.self, account: 0, kind: "canceledDelivery", id: canceled.id.uuidString)?.canceledAt)
            XCTAssertNil(try store.value(DeliveryJob.self, account: 0, kind: "delivery", id: canceled.id.uuidString))
        }
    }

    @MainActor func testStaleForeignGetRequiresSessionLockThenRetainsExactReceiptAndUnknownEvidence() throws {
        try fixture { delivery, store, _ in
            for receipt in [nil, UUID()] as [UUID?] {
                let job = try seed(store, stage: .provenanceRead, receipt: receipt)
                let now = try XCTUnwrap(job.transferStarted).addingTimeInterval(31)
                let session = try XCTUnwrap(job.transferSession)
                if receipt == nil {
                    XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: job.id, sessionIdentifier: session, now: now))
                    try delivery.attach(session)
                }
                let recovered = try XCTUnwrap(delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: receipt ?? job.id, sessionIdentifier: session, now: now))
                XCTAssertEqual(recovered.stage, .provenanceRead)
                XCTAssertEqual(recovered.receiptID, receipt)
                XCTAssertNil(recovered.transferID)
                XCTAssertEqual(recovered.draft.blockID, 900)
                XCTAssertEqual(recovered.connected, [101, 102])
                XCTAssertEqual(recovered.lastTransferOutcome?.responseMissing, true)
                XCTAssertEqual(recovered.lastTransferOutcome?.receiptID, receipt ?? job.id)
                XCTAssertNil(recovered.lastTransferOutcome?.status)
                XCTAssertEqual(try delivery.request(recovered, token: "fixture").request.httpMethod, "GET")
                XCTAssertNil(try delivery.accept(.init(status: 200, body: Data(), error: nil, retryAfter: nil), id: job.id, transferID: "foreign-read"))
            }
        }
    }

    @MainActor func testFreshUnknownAgeChangedReceiptAndChangedTransferCannotBeRotated() throws {
        try fixture { delivery, store, _ in
            var job = try seed(store, stage: .provenanceRead, receipt: UUID())
            let session = try XCTUnwrap(job.transferSession), receipt = try XCTUnwrap(job.receiptID)
            let started = try XCTUnwrap(job.transferStarted)
            try delivery.attach(session)
            for interval: TimeInterval in [0, 29, 30] {
                XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: receipt, sessionIdentifier: session, now: started.addingTimeInterval(interval)))
            }
            XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: UUID(), sessionIdentifier: session, now: started.addingTimeInterval(31)))
            XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "different", receiptID: receipt, sessionIdentifier: session, now: started.addingTimeInterval(31)))
            job.transferStarted = nil
            try store.save(job, account: 0, kind: "delivery", id: job.id.uuidString)
            XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: receipt, sessionIdentifier: session))
            XCTAssertEqual(try store.value(DeliveryJob.self, account: 0, kind: "delivery", id: job.id.uuidString)?.transferID, "foreign-read")
        }
    }

    @MainActor func testForeignMutationAndCurrentProcessGetNeverUseElapsedTimeReplay() throws {
        try fixture { delivery, store, _ in
            try delivery.attach("fixture.foreign.delivery")
            for stage: CaptureDeliveryStage in [.presign, .upload, .create, .connect, .update, .provenanceWrite] {
                let job = try seed(store, stage: stage, receipt: UUID())
                XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: job.receiptID!, sessionIdentifier: "fixture.foreign.delivery", now: job.transferStarted!.addingTimeInterval(86_400)))
                XCTAssertEqual(try store.value(DeliveryJob.self, account: 0, kind: "delivery", id: job.id.uuidString)?.stage, stage)
            }
            var current = try seed(store, stage: .provenanceRead, receipt: UUID())
            current.transferID = nil; current.transferSession = nil
            try store.save(current, account: 0, kind: "delivery", id: current.id.uuidString)
            current = try XCTUnwrap(delivery.reserveTransfer(current, transferID: "current-read"))
            try delivery.attach(current.transferSession!)
            XCTAssertNil(try delivery.recoverStaleForeignRead(current.id, transferID: "current-read", receiptID: current.receiptID!, sessionIdentifier: current.transferSession!, now: current.transferStarted!.addingTimeInterval(86_400)))
        }
    }

    @MainActor func testCanceledForeignReadCannotBeReopenedByRollbackDraftOrElapsedTime() throws {
        try fixture { delivery, store, _ in
            let job = try seed(store, stage: .provenanceRead, receipt: UUID())
            try delivery.attach(job.transferSession!)
            try delivery.cancel(job.id, accountID: 42)
            // Simulate an older writer restoring its previously decoded journal.
            try store.save(job, account: 0, kind: "delivery", id: job.id.uuidString)
            XCTAssertNil(try delivery.recoverStaleForeignRead(job.id, transferID: "foreign-read", receiptID: job.receiptID!, sessionIdentifier: job.transferSession!, now: job.transferStarted!.addingTimeInterval(31)))
            XCTAssertNotNil(try store.value(DeliveryJob.self, account: 0, kind: "canceledDelivery", id: job.id.uuidString)?.canceledAt)
        }
    }

    @MainActor func testAutoRecoverResumesSystemInterruptionsAndKnownBlocksWhileRespectingUserPause() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try CaptureStore(url: root.appendingPathComponent("capture.sqlite"))
        let delivery = try CaptureDelivery(store: store, credentials: CredentialStore(accessGroup: nil), directory: root.appendingPathComponent("delivery"), group: "fixture", identifier: "fixture", ingestBase: nil)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SelfHealReconcileProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel(); SelfHealReconcileProtocol.reset() }
        delivery.reconcileSession = session

        let channel = Channel(id: 101, title: "Inbox", slug: "inbox", visibility: "private", owner: .init(id: 42, name: "Fixture", slug: "fixture", type: "User"))

        // 1. System-interrupted pre-create job -> should auto-recover
        var interruptedDraft = CaptureDraft(accountID: 42, defaultChannel: channel, input: "https://example.test/one")
        interruptedDraft.phase = .queued
        let interruptedJob = DeliveryJob(id: interruptedDraft.id, receiptID: UUID(), draft: interruptedDraft, prepared: .init(payload: [:], update: [:]), attemptedChannelIDs: [], resumeStage: .reading, stage: .attention, stopRequestedAt: Date(), interruption: .init(reason: .executionClaimLost, stage: .reading, transferID: nil))
        try store.save(interruptedJob, account: 0, kind: "delivery", id: interruptedJob.id.uuidString)

        // 2. Explicit user-paused job -> must NOT auto-recover
        var pausedDraft = CaptureDraft(accountID: 42, defaultChannel: channel, input: "https://example.test/two")
        pausedDraft.phase = .queued
        let pausedJob = DeliveryJob(id: pausedDraft.id, receiptID: UUID(), draft: pausedDraft, prepared: .init(payload: [:], update: [:]), attemptedChannelIDs: [], resumeStage: .reading, stage: .attention, stopRequestedAt: Date(), interruption: .init(reason: .userPause, stage: .reading, transferID: nil))
        try store.save(pausedJob, account: 0, kind: "delivery", id: pausedJob.id.uuidString)

        // 3. Uncertain create whose block exists on Are.na -> should adopt blockID & clear uncertain
        var uncertainFoundDraft = CaptureDraft(accountID: 42, defaultChannel: channel, input: "https://example.test/three")
        uncertainFoundDraft.phase = .uncertain
        let uncertainFoundJob = DeliveryJob(id: uncertainFoundDraft.id, receiptID: UUID(), draft: uncertainFoundDraft, prepared: .init(payload: ["value": .string("hello")], update: [:]), attemptedChannelIDs: [101], stage: .attention, problem: "Couldn't confirm this save.")
        try store.save(uncertainFoundJob, account: 0, kind: "delivery", id: uncertainFoundJob.id.uuidString)

        // 4. Uncertain create affirmatively absent on Are.na -> should re-queue create
        var uncertainAbsentDraft = CaptureDraft(accountID: 42, defaultChannel: channel, input: "https://example.test/four")
        uncertainAbsentDraft.phase = .uncertain
        let uncertainAbsentJob = DeliveryJob(id: uncertainAbsentDraft.id, receiptID: UUID(), draft: uncertainAbsentDraft, prepared: .init(payload: ["value": .string("absent")], update: [:]), attemptedChannelIDs: [101], stage: .attention, problem: "Couldn't confirm this save.")
        try store.save(uncertainAbsentJob, account: 0, kind: "delivery", id: uncertainAbsentJob.id.uuidString)

        SelfHealReconcileProtocol.userBlocksJSON = """
        {"data":[{"id":7777,"created_at":"2026-12-08T20:00:00Z","metadata":{"arena_capture_id":"\(uncertainFoundJob.id.uuidString)"}}],"meta":{"has_more_pages":false}}
        """

        let recovered = await delivery.autoRecoverInterruptedSaves(accountID: 42, advanceRecovered: false, tokenOverride: "fixture-token")
        XCTAssertEqual(recovered, 3)

        let updatedInterrupted = try XCTUnwrap(store.value(DeliveryJob.self, account: 0, kind: "delivery", id: interruptedJob.id.uuidString))
        XCTAssertNil(updatedInterrupted.stopRequestedAt)
        XCTAssertEqual(updatedInterrupted.stage, .reading)

        let stillPaused = try XCTUnwrap(store.value(DeliveryJob.self, account: 0, kind: "delivery", id: pausedJob.id.uuidString))
        XCTAssertNotNil(stillPaused.stopRequestedAt)
        XCTAssertEqual(stillPaused.stage, .attention)

        let adopted = try XCTUnwrap(store.value(DeliveryJob.self, account: 0, kind: "delivery", id: uncertainFoundJob.id.uuidString))
        XCTAssertEqual(adopted.draft.blockID, 7777)
        XCTAssertEqual(adopted.stage, .read)
        XCTAssertEqual(adopted.draft.phase, .checking)

        let retried = try XCTUnwrap(store.value(DeliveryJob.self, account: 0, kind: "delivery", id: uncertainAbsentJob.id.uuidString))
        XCTAssertNil(retried.draft.blockID)
        XCTAssertEqual(retried.stage, .create)
        XCTAssertEqual(retried.draft.phase, .queued)
    }

    @MainActor private func fixture(_ action: (CaptureDelivery, CaptureStore, URL) throws -> Void) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try CaptureStore(url: root.appendingPathComponent("capture.sqlite"))
        let delivery = try CaptureDelivery(store: store, credentials: CredentialStore(accessGroup: nil), directory: root.appendingPathComponent("delivery"), group: "fixture", identifier: "fixture", ingestBase: nil)
        try action(delivery, store, root)
    }

    @MainActor private func seed(_ store: CaptureStore, stage: CaptureDeliveryStage, receipt: UUID?) throws -> DeliveryJob {
        let channel = Channel(id: 101, title: "Inbox", slug: "inbox", visibility: "private", owner: .init(id: 42, name: "Fixture", slug: "fixture", type: "User"))
        var draft = CaptureDraft(accountID: 42, defaultChannel: channel, input: "https://example.test/article")
        draft.blockID = 900; draft.phase = .checking
        var job = DeliveryJob(id: draft.id, receiptID: receipt, draft: draft, prepared: .init(payload: [:], update: [:]), attemptedChannelIDs: [101, 102], contentVerified: true, stage: stage, transferID: "foreign-read", transferSession: "fixture.foreign.delivery", transferStarted: Date().addingTimeInterval(-86_400), connected: [101, 102])
        job.provenance = try CaptureConnectionProvenance(draft: { var d = draft; d.provenanceChannelID = 101; return d }(), prepared: job.prepared)
        job.provenanceConnectionID = 777
        try store.save(job, account: 0, kind: "delivery", id: job.id.uuidString)
        return job
    }
}

private final class SelfHealReconcileProtocol: URLProtocol {
    static var userBlocksJSON = #"{"data":[],"meta":{"has_more_pages":false}}"#
    static func reset() { userBlocksJSON = #"{"data":[],"meta":{"has_more_pages":false}}"# }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body = request.url?.path.contains("/users/") == true
            ? Self.userBlocksJSON
            : #"{"data":[],"meta":{"has_more_pages":false}}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() { }
}
