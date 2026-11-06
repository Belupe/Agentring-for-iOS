import Foundation

/// User-facing call strings, in one place so the catalog stays easy to audit.
enum CallStrings {
    static var incoming: String { String(localized: "Incoming call", table: "Calls") }
    static var connecting: String { String(localized: "Connecting…", table: "Calls") }
    static var reconnecting: String { String(localized: "Reconnecting…", table: "Calls") }
    static var urgent: String { String(localized: "Urgent", table: "Calls") }
    static var decline: String { String(localized: "Decline", table: "Calls") }
    static var callEnded: String { String(localized: "Call ended", table: "Calls") }
    static var agentHungUp: String { String(localized: "The agent hung up", table: "Calls") }
    static var declined: String { String(localized: "Call declined", table: "Calls") }
    static var missed: String { String(localized: "Missed call", table: "Calls") }
    static var unavailable: String { String(localized: "This call is no longer available", table: "Calls") }
    static var failed: String { String(localized: "Couldn't connect the call", table: "Calls") }
    static var connectionLost: String { String(localized: "Connection lost", table: "Calls") }
    static var agentDeclined: String { String(localized: "The agent declined the call", table: "Calls") }
    static var agentNoAnswer: String { String(localized: "The agent didn't answer", table: "Calls") }
    static var agentOffline: String { String(localized: "The agent is offline", table: "Calls") }
    static var busy: String { String(localized: "Another call is in progress", table: "Calls") }
    static var callsUnavailable: String { String(localized: "Calls are not set up on your relay (LiveKit)", table: "Calls") }
    static var relayUnreachable: String { String(localized: "Couldn't reach your relay", table: "Calls") }
    static var notPaired: String { String(localized: "This phone is not paired", table: "Calls") }
    static var joinBody: String { String(localized: "Open agentring to join the call.", table: "Calls") }
    static var durationLabel: String { String(localized: "Call duration", table: "Calls") }
    static var connected: String { String(localized: "Connected", table: "Calls") }
    static var noAudio: String { String(localized: "No audio. Hang up and try again.", table: "Calls") }

    static func calling(_ agent: String) -> String {
        String(localized: "Calling \(agent)…", table: "Calls")
    }

    static func joinTitle(_ agent: String) -> String {
        String(localized: "Call in progress with \(agent)", table: "Calls")
    }

    /// Prefix for the CallKit caller line of an urgent call.
    static func urgentLine(_ text: String) -> String {
        String(localized: "Urgent: \(text)", table: "Calls")
    }
}
