import Foundation

/// The pairing code shown by `agentring pair`, scanned or pasted: `{"v":1,"relay_url","pairing_token"}`.
public struct QRPayload: Codable, Sendable, Hashable {
    public let v: Int
    public let relayURL: String
    public let pairingToken: String

    public init(relayURL: String, pairingToken: String) {
        self.v = 1
        self.relayURL = relayURL
        self.pairingToken = pairingToken
    }

    /// The relay URL, already checked by `RelayURLPolicy` when the payload came from `parse`.
    public var url: URL? { URL(string: relayURL) }

    enum CodingKeys: String, CodingKey {
        case v
        case relayURL = "relay_url"
        case pairingToken = "pairing_token"
    }

    public struct InvalidPayload: Error, Sendable, Hashable, LocalizedError {
        public let message: String
        public var errorDescription: String? { message }
    }

    /// Parses a scanned or pasted pairing code. The error message is user-facing.
    public static func parse(_ raw: String) throws(InvalidPayload) -> QRPayload {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let p = try? ProtocolJSON.decoder().decode(QRPayload.self, from: Data(trimmed.utf8)) else {
            throw InvalidPayload(message: "This is not an agentring pairing code")
        }
        guard p.v == 1 else {
            throw InvalidPayload(message: "Unsupported pairing code version \(p.v); update the app")
        }
        guard p.pairingToken.hasPrefix("pt_") else {
            throw InvalidPayload(message: "Invalid pairing token")
        }
        do {
            try RelayURLPolicy.check(p.relayURL)
        } catch {
            throw InvalidPayload(message: error.message)
        }
        return p
    }
}
