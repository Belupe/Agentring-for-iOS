import AgentringKit
import Foundation
import UIKit

/// `POST /v1/pair` with a scanned or pasted code, then stores the pairing.
@MainActor enum PairingService {
    /// Checks the code locally; throws a user-facing error before any network call.
    static func parse(_ raw: String) throws -> (payload: QRPayload, url: URL) {
        let payload = try QRPayload.parse(raw)
        let url = try RelayURLPolicy.check(payload.relayURL)
        return (payload, url)
    }

    static func pair(payload: QRPayload, url: URL) async throws -> Pairing {
        let tokens = TokenStore.shared
        let request = PairRequest(
            pairingToken: payload.pairingToken,
            deviceName: UIDevice.current.name,
            platform: .ios,
            appVersion: SharedConfig.appVersion,
            apnsToken: tokens.apnsToken,
            voipToken: tokens.voipToken,
            apnsEnv: SharedConfig.apnsEnvironment)
        let api = RelayAPI(baseURL: url, token: nil, userAgent: "agentring-ios/\(SharedConfig.appVersion)")
        let response = try await api.pair(request)

        // A new pairing starts clean: messages and seq belong to the previous relay.
        EventSync.shared.reset()
        MessageStore.shared.clear()
        let pairing = Pairing(relayURL: url, relayID: response.relayID, deviceID: response.deviceID,
                              deviceJWT: response.deviceJWT, pushSecret: response.pushSecret,
                              agentName: response.agentName)
        try PairingStore.shared.save(pairing)
        if tokens.apnsToken != nil || tokens.voipToken != nil {
            tokens.markUploaded()
        } else {
            tokens.resetUploaded()
        }
        return pairing
    }
}
