import Foundation
import XCTest
@testable import CaptureCore

private final class AuthenticationProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let accepted = request.url?.absoluteString == "https://api.are.na/v3/me"
            && request.httpMethod == "GET"
            && request.value(forHTTPHeaderField: "Authorization") == "Bearer test-access-token"
        let body = accepted
            ? #"{"id":1,"name":"Test account","slug":"test-account","tier":"free"}"#
            : #"{"error":"Unauthorized"}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: accepted ? 200 : 401, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() { }
}

final class AuthenticationTests: XCTestCase {
    private func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AuthenticationProtocol.self]
        return URLSession(configuration: configuration)
    }

    func testAccountCheckSendsBearerTokenToV3Me() async throws {
        let session = session(); defer { session.invalidateAndCancel() }
        let account = try await ArenaAPI(token: "test-access-token", session: session).me()
        XCTAssertEqual(account.id, 1)
    }

    func testRejectedInitialTokenDoesNotClaimAnExpiredSessionOrSavedDraft() async throws {
        let session = session(); defer { session.invalidateAndCancel() }
        do {
            _ = try await ArenaAPI(token: "rejected-token", session: session).me()
            XCTFail("A rejected token must not connect an account")
        } catch let error as CaptureError {
            guard case .http(401, _) = error else { return XCTFail("Expected HTTP 401") }
            XCTAssertTrue(error.localizedDescription.contains("HTTP 401"))
            XCTAssertFalse(error.localizedDescription.contains("expired"))
            XCTAssertFalse(error.localizedDescription.contains("draft"))
            XCTAssertFalse(error.localizedDescription.contains("rejected-token"))
        }
    }

    func testOAuthAuthorizationRequestUsesPKCES256AndWriteScope() throws {
        let request = try ArenaOAuth.makeAuthorizationRequest(
            clientID: "test-client-id",
            callbackScheme: "arena-capture"
        )
        XCTAssertEqual(request.redirectURI, "arena-capture://oauth")
        XCTAssertGreaterThanOrEqual(request.codeVerifier.count, 43)
        XCTAssertLessThanOrEqual(request.codeVerifier.count, 128)
        XCTAssertEqual(request.codeChallenge, ArenaOAuth.codeChallenge(for: request.codeVerifier))
        let components = try XCTUnwrap(URLComponents(url: request.authorizeURL, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.scheme, "https")
        XCTAssertEqual(components.host, "www.are.na")
        XCTAssertEqual(components.path, "/oauth/authorize")
        let items = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(items["client_id"], "test-client-id")
        XCTAssertEqual(items["redirect_uri"], "arena-capture://oauth")
        XCTAssertEqual(items["response_type"], "code")
        XCTAssertEqual(items["scope"], "write")
        XCTAssertEqual(items["state"], request.state)
        XCTAssertEqual(items["code_challenge"], request.codeChallenge)
        XCTAssertEqual(items["code_challenge_method"], "S256")
    }

    func testOAuthCallbackValidationRejectsBadStateAndSurfacesProviderErrors() throws {
        let valid = URL(string: "ARENA-CAPTURE://oauth?code=auth-code-123&state=expected-state")!
        XCTAssertEqual(
            try ArenaOAuth.validateCallback(valid, callbackScheme: "arena-capture", expectedState: "expected-state"),
            "auth-code-123"
        )

        let wrongState = URL(string: "arena-capture://oauth?code=auth-code-123&state=other-state")!
        XCTAssertThrowsError(try ArenaOAuth.validateCallback(wrongState, callbackScheme: "arena-capture", expectedState: "expected-state"))

        let duplicateState = URL(string: "arena-capture://oauth?code=auth-code-123&state=expected-state&state=expected-state")!
        XCTAssertThrowsError(try ArenaOAuth.validateCallback(duplicateState, callbackScheme: "arena-capture", expectedState: "expected-state"))

        let denied = URL(string: "arena-capture://oauth?error=access_denied&state=expected-state")!
        XCTAssertThrowsError(try ArenaOAuth.validateCallback(denied, callbackScheme: "arena-capture", expectedState: "expected-state")) { error in
            XCTAssertTrue(error.localizedDescription.contains("declined"))
        }

        let providerError = URL(string: "arena-capture://oauth?error=invalid_request&error_description=Invalid%20redirect%20URI")!
        XCTAssertThrowsError(try ArenaOAuth.validateCallback(providerError, callbackScheme: "arena-capture", expectedState: "expected-state")) { error in
            XCTAssertTrue(error.localizedDescription.contains("Invalid redirect URI"))
        }
    }

    func testOAuthTokenExchangeSendsFormEncodedBodyAndChecksWriteScope() async throws {
        OAuthTokenProtocol.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OAuthTokenProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel(); OAuthTokenProtocol.reset() }

        OAuthTokenProtocol.nextResponse = (200, #"{"access_token":"oauth-token-xyz","token_type":"Bearer","scope":"write","created_at":1702900000}"#)
        let token = try await ArenaOAuth.exchangeCode(
            clientID: "client+id",
            redirectURI: "arena-capture://oauth",
            code: "code=1&2",
            codeVerifier: "verifier_abc-123.xyz~",
            session: session
        )
        XCTAssertEqual(token, "oauth-token-xyz")
        let captured = try XCTUnwrap(OAuthTokenProtocol.lastRequest)
        XCTAssertEqual(captured.url?.absoluteString, "https://api.are.na/v3/oauth/token")
        XCTAssertEqual(captured.httpMethod, "POST")
        XCTAssertEqual(captured.value(forHTTPHeaderField: "Content-Type"), "application/x-www-form-urlencoded")
        XCTAssertEqual(captured.value(forHTTPHeaderField: "Accept"), "application/json")
        let body = try XCTUnwrap(OAuthTokenProtocol.lastBodyString)
        XCTAssertEqual(
            body,
            "grant_type=authorization_code&client_id=client%2Bid&redirect_uri=arena-capture%3A%2F%2Foauth&code=code%3D1%262&code_verifier=verifier_abc-123.xyz~"
        )

        OAuthTokenProtocol.nextResponse = (200, #"{"access_token":"read-only-token","token_type":"Bearer","scope":"read","created_at":1702900000}"#)
        do {
            _ = try await ArenaOAuth.exchangeCode(
                clientID: "client",
                redirectURI: "arena-capture://oauth",
                code: "code",
                codeVerifier: "verifier",
                session: session
            )
            XCTFail("Read-only OAuth token must be rejected")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("write access"))
        }

        OAuthTokenProtocol.nextResponse = (400, #"{"error":"invalid_grant","error_description":"The provided authorization grant is invalid, expired, or revoked."}"#)
        do {
            _ = try await ArenaOAuth.exchangeCode(
                clientID: "client",
                redirectURI: "arena-capture://oauth",
                code: "secret-code",
                codeVerifier: "secret-verifier",
                session: session
            )
            XCTFail("HTTP 400 must fail token exchange")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("invalid, expired, or revoked"))
            XCTAssertFalse(error.localizedDescription.contains("secret-code"))
            XCTAssertFalse(error.localizedDescription.contains("secret-verifier"))
        }
    }
}

private final class OAuthTokenProtocol: URLProtocol {
    static var nextResponse: (Int, String) = (200, "{}")
    static var lastRequest: URLRequest?
    static var lastBodyString: String?

    static func reset() {
        nextResponse = (200, "{}")
        lastRequest = nil
        lastBodyString = nil
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lastRequest = request
        if let body = request.httpBody {
            Self.lastBodyString = String(data: body, encoding: .utf8)
        } else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read > 0 { data.append(buffer, count: read) } else { break }
            }
            Self.lastBodyString = String(data: data, encoding: .utf8)
        }
        let (status, body) = Self.nextResponse
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() { }
}
