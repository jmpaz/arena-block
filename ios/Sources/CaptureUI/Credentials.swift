#if os(iOS)
import AuthenticationServices
import CaptureCore
import UIKit

@MainActor
final class OAuthConnection: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private let window: UIWindow
    init(window: UIWindow) { self.window = window }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }

    func connect(clientID: String, callbackScheme: String) async throws -> String {
        let auth = try ArenaOAuth.makeAuthorizationRequest(clientID: clientID, callbackScheme: callbackScheme)
        let callback: URL = try await withCheckedThrowingContinuation { continuation in
            let webSession = ASWebAuthenticationSession(url: auth.authorizeURL, callbackURLScheme: callbackScheme) { result, error in
                if let result { continuation.resume(returning: result) }
                else { continuation.resume(throwing: error ?? CaptureError.message("Account connection was cancelled.")) }
            }
            webSession.presentationContextProvider = self
            session = webSession
            if !webSession.start() {
                session = nil
                continuation.resume(throwing: CaptureError.message("Could not open the account connection."))
            }
        }
        defer { session = nil }
        let code = try ArenaOAuth.validateCallback(callback, callbackScheme: callbackScheme, expectedState: auth.state)
        return try await ArenaOAuth.exchangeCode(
            clientID: clientID,
            redirectURI: auth.redirectURI,
            code: code,
            codeVerifier: auth.codeVerifier
        )
    }
}

#endif
