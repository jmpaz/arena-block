import CryptoKit
import Foundation
import Security

public enum ArenaOAuth {
    public static let authorizeEndpoint = URL(string: "https://www.are.na/oauth/authorize")!
    public static let tokenEndpoint = URL(string: "https://api.are.na/v3/oauth/token")!

    public struct AuthorizationRequest: Equatable, Sendable {
        public let authorizeURL: URL
        public let redirectURI: String
        public let state: String
        public let codeVerifier: String
        public let codeChallenge: String
    }

    public static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func randomToken(byteCount: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw CaptureError.message("Could not begin a secure connection.")
        }
        return base64URLEncode(Data(bytes))
    }

    public static func codeChallenge(for verifier: String) -> String {
        base64URLEncode(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    public static func makeAuthorizationRequest(
        clientID: String,
        callbackScheme: String,
        scope: String = "write",
        verifier: String? = nil,
        state: String? = nil
    ) throws -> AuthorizationRequest {
        let trimmedClientID = clientID.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedScheme = callbackScheme.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedClientID.isEmpty, !trimmedClientID.contains("$(") else {
            throw CaptureError.message("OAuth is not configured for this build.")
        }
        guard !trimmedScheme.isEmpty, !trimmedScheme.contains("$(") else {
            throw CaptureError.message("The OAuth callback scheme is not configured for this build.")
        }
        let resolvedVerifier = try verifier ?? randomToken(byteCount: 48)
        let resolvedState = try state ?? randomToken(byteCount: 32)
        let challenge = codeChallenge(for: resolvedVerifier)
        let redirectURI = "\(trimmedScheme)://oauth"
        var components = URLComponents(url: authorizeEndpoint, resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "client_id", value: trimmedClientID),
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: scope),
            URLQueryItem(name: "state", value: resolvedState),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256")
        ]
        guard let authorizeURL = components.url else {
            throw CaptureError.message("Could not construct the Are.na authorization link.")
        }
        return AuthorizationRequest(
            authorizeURL: authorizeURL,
            redirectURI: redirectURI,
            state: resolvedState,
            codeVerifier: resolvedVerifier,
            codeChallenge: challenge
        )
    }

    public static func validateCallback(
        _ callback: URL,
        callbackScheme: String,
        expectedState: String
    ) throws -> String {
        let components = URLComponents(url: callback, resolvingAgainstBaseURL: false)
        let parameters = components?.queryItems ?? []
        guard callback.scheme?.lowercased() == callbackScheme.lowercased(),
              callback.host?.lowercased() == "oauth" else {
            throw CaptureError.message("The account connection could not be verified. Please try again.")
        }
        if let oauthError = parameters.first(where: { $0.name == "error" })?.value, !oauthError.isEmpty {
            if oauthError == "access_denied" {
                throw CaptureError.message("Are.na authorization was declined.")
            }
            if let description = parameters.first(where: { $0.name == "error_description" })?.value, !description.isEmpty {
                throw CaptureError.message("Are.na could not authorize this connection: \(description)")
            }
            throw CaptureError.message("Are.na could not authorize this connection (\(oauthError)).")
        }
        let states = parameters.filter { $0.name == "state" }
        let codes = parameters.filter { $0.name == "code" }
        guard states.count == 1,
              states[0].value == expectedState,
              codes.count == 1,
              let code = codes[0].value,
              !code.isEmpty else {
            throw CaptureError.message("The account connection could not be verified. Please try again.")
        }
        return code
    }

    private static let formUnreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    public static func formURLEncoded(_ pairs: [(String, String)]) -> Data {
        let encoded = pairs.map { key, value in
            let encodedKey = key.addingPercentEncoding(withAllowedCharacters: formUnreserved) ?? ""
            let encodedValue = value.addingPercentEncoding(withAllowedCharacters: formUnreserved) ?? ""
            return "\(encodedKey)=\(encodedValue)"
        }.joined(separator: "&")
        return Data(encoded.utf8)
    }

    public static func tokenRequest(
        clientID: String,
        redirectURI: String,
        code: String,
        codeVerifier: String
    ) -> URLRequest {
        var request = URLRequest(url: tokenEndpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = formURLEncoded([
            ("grant_type", "authorization_code"),
            ("client_id", clientID),
            ("redirect_uri", redirectURI),
            ("code", code),
            ("code_verifier", codeVerifier)
        ])
        return request
    }

    public static func exchangeCode(
        clientID: String,
        redirectURI: String,
        code: String,
        codeVerifier: String,
        requiredScope: String? = "write",
        session: URLSession = CaptureTransport.session
    ) async throws -> String {
        let request = tokenRequest(
            clientID: clientID,
            redirectURI: redirectURI,
            code: code,
            codeVerifier: codeVerifier
        )
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw CaptureError.message("Are.na returned an unreadable response.")
        }
        let body = try? JSONDecoder().decode(JSONValue.self, from: data)
        guard (200..<300).contains(http.statusCode) else {
            if let detail = body?["error_description"]?.string ?? body?["details"]?["message"]?.string ?? body?["error"]?.string,
               !detail.isEmpty {
                throw CaptureError.message("Are.na could not complete the account connection: \(detail)")
            }
            throw CaptureError.message("Are.na could not complete the account connection (HTTP \(http.statusCode)).")
        }
        guard let token = body?["access_token"]?.string, !token.isEmpty else {
            throw CaptureError.message("Are.na did not return an access token.")
        }
        if let requiredScope, let granted = body?["scope"]?.string {
            let scopes = granted.split(whereSeparator: \.isWhitespace).map(String.init)
            guard scopes.contains(requiredScope) else {
                throw CaptureError.message("Are.na did not grant write access.")
            }
        }
        return token
    }
}
