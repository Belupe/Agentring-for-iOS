import AgentringKit
import Foundation
import Observation
import OSLog

extension Pairing {
    /// A REST client authenticated as this device.
    func api() -> RelayAPI {
        RelayAPI(baseURL: relayURL, token: deviceJWT, userAgent: "agentring-ios/\(SharedConfig.appVersion)")
    }
}

/// The APNs alert token (UNUserNotificationCenter registration) and the PushKit VoIP token, as hex.
/// A changed token is uploaded with `POST /v1/device/apns` when the phone is paired, and every token
/// on each foreground; pairing sends the known tokens in the `/v1/pair` request itself.
@MainActor @Observable final class TokenStore {
    static let shared = TokenStore()

    var apnsToken: String? {
        didSet { if apnsToken != oldValue { persistAndUpload() } }
    }

    var voipToken: String? {
        didSet { if voipToken != oldValue { persistAndUpload() } }
    }

    /// Last upload failure, for Settings > Diagnostics.
    private(set) var lastUploadError: String?

    private let defaults = UserDefaults.standard
    private var uploading = false
    private static let log = Logger(subsystem: "dev.agentring", category: "tokens")

    private init() {
        apnsToken = defaults.string(forKey: Keys.apns)
        voipToken = defaults.string(forKey: Keys.voip)
    }

    /// The pair request carried these tokens: no separate upload needed.
    func markUploaded() {
        defaults.set(signature, forKey: Keys.uploaded)
        lastUploadError = nil
    }

    /// Forgets what the relay has, so the next pairing or launch uploads again.
    func resetUploaded() {
        defaults.removeObject(forKey: Keys.uploaded)
        lastUploadError = nil
    }

    /// Uploads the tokens if the relay may not have the current ones. `force` is for the foreground:
    /// the relay drops a token APNs rejects without telling the phone, and the upload is idempotent.
    func uploadIfNeeded(force: Bool = false) {
        guard !uploading, apnsToken != nil || voipToken != nil,
              force || defaults.string(forKey: Keys.uploaded) != signature,
              let pairing = PairingStore.shared.current
        else { return }
        uploading = true
        let tokens = APNsTokens(apnsToken: apnsToken, voipToken: voipToken, apnsEnv: SharedConfig.apnsEnvironment)
        let sent = signature
        Task {
            defer { uploading = false }
            do {
                try await pairing.api().updateAPNsTokens(tokens)
                defaults.set(sent, forKey: Keys.uploaded)
                lastUploadError = nil
                // A token may have changed while the request was in flight.
                if sent != signature { uploadIfNeeded() }
            } catch let e as RelayAPIError where e.isUnauthorized {
                AppModel.shared.handleRevoked()
            } catch {
                Self.log.error("token upload failed: \(error.localizedDescription, privacy: .public)")
                lastUploadError = error.localizedDescription
            }
        }
    }

    private func persistAndUpload() {
        defaults.set(apnsToken, forKey: Keys.apns)
        defaults.set(voipToken, forKey: Keys.voip)
        uploadIfNeeded()
    }

    private var signature: String {
        "\(apnsToken ?? "-")|\(voipToken ?? "-")|\(SharedConfig.apnsEnvironment.rawValue)"
    }

    private enum Keys {
        static let apns = "apns_token"
        static let voip = "voip_token"
        static let uploaded = "apns_tokens_uploaded"
    }
}

extension Data {
    /// Lowercase hex, the form APNs and the relay use for device tokens.
    var hexString: String { map { String(format: "%02x", $0) }.joined() }
}
