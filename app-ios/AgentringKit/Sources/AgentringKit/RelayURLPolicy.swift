import Foundation

public struct URLPolicyError: Error, Sendable, Hashable, LocalizedError {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}

/// TLS is mandatory, except for plain-HTTP relays on a private network
/// (self-hosting on a LAN, local development, CI).
public enum RelayURLPolicy {
    /// Validates a relay base URL and returns it parsed.
    @discardableResult
    public static func check(_ url: String) throws(URLPolicyError) -> URL {
        guard let parsed = URL(string: url), let host = parsed.host(percentEncoded: false), !host.isEmpty else {
            throw URLPolicyError("Invalid relay URL")
        }
        switch parsed.scheme?.lowercased() {
        case "https":
            return parsed
        case "http":
            guard isPrivateHost(host) else {
                throw URLPolicyError("The relay must use https:// (http is only allowed on a local network)")
            }
            return parsed
        default:
            throw URLPolicyError("The relay URL must start with https://")
        }
    }

    /// The LiveKit URL carries the call's join token, so it must be wss:// unless the
    /// server is on a private network.
    @discardableResult
    public static func checkLiveKit(_ url: String) throws(URLPolicyError) -> URL {
        guard let parsed = URL(string: url), let host = parsed.host(percentEncoded: false), !host.isEmpty else {
            throw URLPolicyError("Invalid LiveKit URL")
        }
        switch parsed.scheme?.lowercased() {
        case "wss", "https":
            return parsed
        case "ws", "http":
            guard isPrivateHost(host) else {
                throw URLPolicyError("LiveKit must use wss:// (ws is only allowed on a local network)")
            }
            return parsed
        default:
            throw URLPolicyError("Invalid LiveKit URL scheme")
        }
    }

    /// localhost, `.local`, loopback, RFC 1918 and CGNAT (100.64/10, e.g. Tailscale) IPv4.
    public static func isPrivateHost(_ host: String) -> Bool {
        let h = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if h == "localhost" || h.hasSuffix(".local") || h == "::1" { return true }
        let parts = h.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard parts.count == 4, parts.allSatisfy({ $0 != nil && (0...255).contains($0!) }) else { return false }
        let a = parts[0]!, b = parts[1]!
        return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && (16...31).contains(b))
            || (a == 100 && (64...127).contains(b))
    }
}
