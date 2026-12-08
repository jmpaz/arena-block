import XCTest
@testable import CaptureCore

final class ThreadsInputTests: XCTestCase {
    func testThreadsAliasesAndTrackingKeepOnePostIdentity() throws {
        let original = "https://www.threads.net/@Example/post/AbC_123-"
        let variants = [original, "https://threads.com/@example/post/AbC_123-/?igshid=tracking#reply",
                        "https://www.threads.com/@renamed/post/AbC_123-"]
        for value in variants {
            let url = try XCTUnwrap(URL(string: value))
            XCTAssertTrue(CaptureInput.isThreadsPost(url))
            XCTAssertEqual(CaptureInput.canonicalSourceIdentity(url), "threads:AbC_123-")
        }
        XCTAssertEqual(try CaptureInput.postURLs(variants.joined(separator: "\n")).count, 1)
        XCTAssertNotEqual(CaptureInput.canonicalSourceIdentity(URL(string: original)!),
                          CaptureInput.canonicalSourceIdentity(URL(string: original.replacingOccurrences(of: "AbC", with: "abc"))!))
    }

    func testThreadsRecognitionRejectsProfilesAndUnsupportedURLs() {
        for value in ["https://threads.com/@example", "https://threads.com/@example/post/",
                      "https://threads.com/@example/post/123/replies", "https://example.com/@example/post/123",
                      "http://threads.com/@example/post/123", "https://threads.com:8443/@example/post/123",
                      "https://user:password@threads.com/@example/post/123"] {
            XCTAssertFalse(CaptureInput.isThreadsPost(URL(string: value)!), value)
        }
    }

    func testThreadsSelectionDeduplicatesEquivalentPrimaryAndExtraPosts() throws {
        let selection = try CaptureInput.selectedPosts("https://threads.net/@example/post/123\nhttps://threads.com/@example/post/123?ref=share\nhttps://threads.com/@example/post/456",
                                                       roles: [.extra, .primary, .extra])
        XCTAssertEqual(selection.primary.map(CaptureInput.canonicalSourceIdentity), ["threads:123"])
        XCTAssertEqual(selection.extra.map(CaptureInput.canonicalSourceIdentity), ["threads:456"])
    }
}
