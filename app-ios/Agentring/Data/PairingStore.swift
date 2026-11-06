import Foundation
import Observation

struct Pairing: Codable, Sendable, Hashable {
    let relayURL: URL
    let relayID: String
    let deviceID: String
    let deviceJWT: String
    let pushSecret: String
    let agentName: String

    var relayHost: String {
        var host = relayURL.host(percentEncoded: false) ?? relayURL.absoluteString
        if let port = relayURL.port { host += ":\(port)" }
        return host
    }
}

/// The pairing with one relay. Secrets live in the shared Keychain (SecretStore); the rest in the
/// App Group defaults so the Notification Service Extension can read the relay id and agent name.
/// Compiled into both targets.
@MainActor @Observable final class PairingStore {
    static let shared = PairingStore()

    private(set) var current: Pairing?

    private init() {
        current = Self.load()
    }

    func save(_ p: Pairing) throws {
        try SecretStore.write(p.deviceJWT, for: .deviceJWT)
        try SecretStore.write(p.pushSecret, for: .pushSecret)
        try saveInfo(p)
        current = p
    }

    /// The relay can rename the agent; keeps the cached name in sync.
    func updateAgentName(_ name: String) {
        guard let p = current, p.agentName != name, !name.isEmpty else { return }
        let renamed = Pairing(relayURL: p.relayURL, relayID: p.relayID, deviceID: p.deviceID,
                              deviceJWT: p.deviceJWT, pushSecret: p.pushSecret, agentName: name)
        guard (try? saveInfo(renamed)) != nil else { return }
        current = renamed
    }

    /// A launch before first unlock (VoIP push) finds the Keychain locked; try again later.
    func reloadIfNeeded() {
        if current == nil { current = Self.load() }
    }

    func clear() {
        SecretStore.clear()
        SharedConfig.defaults.removeObject(forKey: Self.key)
        current = nil
    }

    /// Reads the pairing without the main actor, for the extension and push handlers.
    nonisolated static func load() -> Pairing? {
        guard let data = SharedConfig.defaults.data(forKey: key),
              let info = try? JSONDecoder().decode(Stored.self, from: data),
              let jwt = SecretStore.read(.deviceJWT),
              let secret = SecretStore.read(.pushSecret)
        else { return nil }
        return Pairing(relayURL: info.relayURL, relayID: info.relayID, deviceID: info.deviceID,
                       deviceJWT: jwt, pushSecret: secret, agentName: info.agentName)
    }

    private func saveInfo(_ p: Pairing) throws {
        let info = Stored(relayURL: p.relayURL, relayID: p.relayID, deviceID: p.deviceID, agentName: p.agentName)
        SharedConfig.defaults.set(try JSONEncoder().encode(info), forKey: Self.key)
    }

    private nonisolated static let key = "pairing"

    private struct Stored: Codable {
        let relayURL: URL
        let relayID: String
        let deviceID: String
        let agentName: String
    }
}
