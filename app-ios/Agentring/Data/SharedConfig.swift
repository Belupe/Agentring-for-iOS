import AgentringKit
import Foundation

/// Build-time values both the app and the Notification Service Extension read from their Info.plist.
/// Compiled into both targets.
enum SharedConfig {
    /// userInfo key the extension sets on a push that failed verification; the app hides it in the foreground.
    static let rejectedPushKey = "agentring_rejected"

    /// `group.<bundle id>`, the App Group shared with the extension.
    static var appGroup: String {
        string("AgentringAppGroup") ?? "group.dev.agentring.ios"
    }

    /// `<team prefix><bundle id>.shared`. Without a team (unsigned simulator builds) the prefix is
    /// empty and SecretStore falls back to the default keychain group.
    static var keychainGroup: String? {
        guard let g = string("AgentringKeychainGroup"), !g.hasPrefix(".") else { return nil }
        return g
    }

    /// `sandbox` in Debug, `production` in Release; sent to the relay with the APNs tokens.
    static var apnsEnvironment: APNsEnvironment {
        string("APNS_ENV").flatMap(APNsEnvironment.init(rawValue:)) ?? .production
    }

    static var appVersion: String {
        string("CFBundleShortVersionString") ?? "0"
    }

    /// Defaults shared with the extension; falls back to the standard suite if the group is missing.
    static var defaults: UserDefaults {
        UserDefaults(suiteName: appGroup) ?? .standard
    }

    private static func string(_ key: String) -> String? {
        guard let s = Bundle.main.object(forInfoDictionaryKey: key) as? String, !s.isEmpty, !s.contains("$(") else {
            return nil
        }
        return s
    }
}
