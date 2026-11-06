import Foundation
import os
import PushKit

/// Registers for VoIP pushes. Only `call.invite` (agent to user) arrives this way, and every push
/// must be reported to CallKit before its completion runs; `CallCoordinator.handleVoIPPush` does that.
@MainActor
final class PushKitRegistry: NSObject {
    static let shared = PushKitRegistry()

    private var registry: PKPushRegistry?
    private let log = Logger(subsystem: "dev.agentring", category: "pushkit")

    /// Call once at launch, before the app returns from `didFinishLaunching`: iOS delivers a pending
    /// VoIP push as soon as the registry exists, and the CallKit provider must be ready by then.
    func start() {
        guard registry == nil else { return }
        _ = CallController.shared
        _ = CallCoordinator.shared
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
        self.registry = registry
    }
}

extension PushKitRegistry: PKPushRegistryDelegate {
    nonisolated func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        let token = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
        MainActor.assumeIsolated {
            TokenStore.shared.voipToken = token
        }
    }

    nonisolated func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        guard type == .voIP else { return }
        MainActor.assumeIsolated {
            log.notice("VoIP token invalidated")
            TokenStore.shared.voipToken = nil
        }
    }

    nonisolated func pushRegistry(
        _ registry: PKPushRegistry,
        didReceiveIncomingPushWith payload: PKPushPayload,
        for type: PKPushType,
        completion: @escaping () -> Void
    ) {
        guard type == .voIP else {
            completion()
            return
        }
        // The registry delivers on the main queue (see `start`).
        nonisolated(unsafe) let dictionary = payload.dictionaryPayload
        nonisolated(unsafe) let done = completion
        MainActor.assumeIsolated {
            CallCoordinator.shared.handleVoIPPush(dictionary, completion: done)
        }
    }
}
