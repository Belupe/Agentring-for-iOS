import AgentringKit
import Foundation

/// Turns relay, network and parsing errors into short sentences for the screen, localized.
/// Server messages that have no mapping are shown as the relay sent them.
enum ErrorText {
    static func describe(_ error: any Error, host: String? = nil) -> String {
        if let e = error as? RelayAPIError { return relay(e) }
        if let e = error as? QRPayload.InvalidPayload { return pairingCode(e.message) }
        if let e = error as? URLPolicyError { return pairingCode(e.message) }
        if let e = error as? URLError { return network(e, host: host) }
        return error.localizedDescription
    }

    /// The machine detail for an error banner: status and code, plus the host.
    static func detail(_ error: any Error, host: String?) -> String? {
        var parts: [String] = []
        if case .http(let status, let code, _) = error as? RelayAPIError { parts.append("\(status) \(code)") }
        if let e = error as? URLError { parts.append("URLError \(e.code.rawValue)") }
        if let host { parts.append(host) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func relay(_ e: RelayAPIError) -> String {
        switch e {
        case .notPaired:
            return String(localized: "This phone is not paired.")
        case .invalidResponse:
            return String(localized: "The relay sent a response this app does not understand.")
        case .http(let status, let code, let message):
            switch code {
            case "invalid_pairing_token":
                return String(localized: "This pairing code expired or was already used. Run agentring pair again for a new one.")
            case "rate_limited":
                return String(localized: "Too many pairing attempts. Wait a minute and try again.")
            case "agent_offline":
                return String(localized: "The agent is offline.")
            case "calls_unavailable":
                return String(localized: "Calls are not set up on your relay (LiveKit).")
            case "busy":
                return String(localized: "Another call is in progress.")
            default:
                if status == 401 { return String(localized: "The relay no longer accepts this phone. Pair it again.") }
                if status >= 500 { return String(localized: "The relay had an internal error (\(status)).") }
                return message
            }
        }
    }

    private static func pairingCode(_ message: String) -> String {
        switch message {
        case "This is not an agentring pairing code":
            return String(localized: "This is not an agentring pairing code.")
        case "Invalid pairing token":
            return String(localized: "The pairing token in this code is not valid.")
        case "Invalid relay URL":
            return String(localized: "The relay address in this code is not valid.")
        case "The relay URL must start with https://":
            return String(localized: "The relay address must start with https://.")
        case "The relay must use https:// (http is only allowed on a local network)":
            return String(localized: "The relay must use https://. Plain http is only allowed on a local network.")
        default:
            if message.hasPrefix("Unsupported pairing code version") {
                return String(localized: "This pairing code is from a newer agentring. Update the app.")
            }
            return message
        }
    }

    private static func network(_ e: URLError, host: String?) -> String {
        let where_ = host ?? String(localized: "the relay")
        switch e.code {
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
            return String(localized: "No network connection.")
        case .cannotFindHost, .dnsLookupFailed:
            return String(localized: "Cannot find \(where_). Check the address and your DNS.")
        case .cannotConnectToHost, .timedOut:
            return String(localized: "Cannot reach \(where_). Check that the relay is running and reachable from this phone.")
        case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
             .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot, .clientCertificateRejected:
            return String(localized: "The TLS connection to \(where_) failed. Check the relay's certificate.")
        case .appTransportSecurityRequiresSecureConnection:
            return String(localized: "iOS blocked plain http to \(where_). Use https://.")
        default:
            return e.localizedDescription
        }
    }
}
