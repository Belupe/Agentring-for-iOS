import Foundation

/// Launch arguments read by the UI tests (AgentringUITests). Compiled out of Release builds.
///
/// `-uiTestReset` wipes the pairing, messages and onboarding state before the first view appears.
/// `-pairingPayload <json>` prefills the pairing code field, standing in for the camera.
/// `-uiTestCallPreview <reason>` opens the call screen as a connected call (screenshots only).
@MainActor enum UITestSupport {
    static func applyLaunchArguments() {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-uiTestReset") {
            AppModel.shared.unpair()
            AppModel.shared.revokedNotice = false
        }
        if let reason = value(after: "-uiTestCallPreview"), let pairing = PairingStore.shared.current {
            CallCoordinator.shared.showPreviewCall(agentName: pairing.agentName, reason: reason)
        }
        #endif
    }

    static var pairingPayload: String? {
        #if DEBUG
        return value(after: "-pairingPayload")
        #else
        return nil
        #endif
    }

    private static func value(after flag: String) -> String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
        return args[i + 1]
    }
}
