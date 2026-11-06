import CryptoKit
import Foundation

/// Verifies signed push payloads, so only events from the paired relay are accepted.
/// `sig = base64url(HMAC-SHA256(base64url_decode(push_secret), utf8(event)))`, over the exact
/// `event` string as received.
public enum PushVerifier {
    public enum Rejection: Error, Sendable, Hashable {
        case unsupportedVersion(String?)
        case wrongRelay
        case missingEvent
        case missingSignature
        case invalidSecret
        case badSignature
        case malformedEvent
    }

    /// The signed keys of an APNs `userInfo` dictionary. Keys that are not
    /// strings or values that are not strings are ignored, like `aps`.
    public static func signedFields(_ payload: [AnyHashable: Any]) -> [String: String] {
        var out: [String: String] = [:]
        for key in ["v", "relay_id", "event", "sig"] {
            if let value = payload[AnyHashable(key)] as? String { out[key] = value }
        }
        return out
    }

    public static func verify(_ payload: [AnyHashable: Any], pushSecret: String, relayID: String) -> Event? {
        try? check(signedFields(payload), pushSecret: pushSecret, relayID: relayID).get()
    }

    public static func verify(_ payload: [String: String], pushSecret: String, relayID: String) -> Event? {
        try? check(payload, pushSecret: pushSecret, relayID: relayID).get()
    }

    /// Like `verify`, with the reason a payload was rejected (for logs).
    public static func check(_ payload: [String: String], pushSecret: String, relayID: String) -> Result<Event, Rejection> {
        guard payload["v"] == "1" else { return .failure(.unsupportedVersion(payload["v"])) }
        guard payload["relay_id"] == relayID else { return .failure(.wrongRelay) }
        guard let event = payload["event"] else { return .failure(.missingEvent) }
        guard let sig = payload["sig"] else { return .failure(.missingSignature) }
        guard let key = Base64URL.decode(pushSecret) else { return .failure(.invalidSecret) }
        guard let mac = Base64URL.decode(sig),
              HMAC<SHA256>.isValidAuthenticationCode(mac, authenticating: Data(event.utf8), using: SymmetricKey(data: key))
        else { return .failure(.badSignature) }
        guard let parsed = try? Event.parse(event) else { return .failure(.malformedEvent) }
        return .success(parsed)
    }

    /// The signature the relay would send for `event`; nil if the secret is not valid base64url.
    public static func sign(pushSecret: String, event: String) -> String? {
        guard let key = Base64URL.decode(pushSecret) else { return nil }
        let mac = HMAC<SHA256>.authenticationCode(for: Data(event.utf8), using: SymmetricKey(data: key))
        return Base64URL.encode(Data(mac))
    }
}

/// Unpadded base64url (RFC 4648 §5); decoding also accepts padding.
public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ string: String) -> Data? {
        guard !string.contains("+"), !string.contains("/") else { return nil }
        var s = string.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rem = s.count % 4
        if rem == 1 { return nil }
        if rem > 0 { s += String(repeating: "=", count: 4 - rem) }
        return Data(base64Encoded: s)
    }
}
