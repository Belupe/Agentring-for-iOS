import AVFoundation
import CallKit
import os
import UIKit

/// What the CallKit provider hands back to the app. Everything arrives on the main queue.
@MainActor
protocol CallControllerDelegate: AnyObject {
    func performStart(_ action: CXStartCallAction)
    func performAnswer(_ action: CXAnswerCallAction)
    func performEnd(_ action: CXEndCallAction)
    func performMute(_ action: CXSetMutedCallAction)
    func audioSessionDidActivate(_ session: AVAudioSession)
    func audioSessionDidDeactivate(_ session: AVAudioSession)
    func providerDidReset()
    func actionTimedOut(_ action: CXAction)
}

/// The app's single CXProvider plus the CXCallController that asks it for actions.
@MainActor
final class CallController: NSObject {
    static let shared = CallController()

    weak var delegate: CallControllerDelegate?

    private let provider: CXProvider
    private let callController = CXCallController(queue: .main)
    private let log = Logger(subsystem: "dev.agentring", category: "callkit")

    override init() {
        let config = CXProviderConfiguration()
        config.supportsVideo = false
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = true
        config.iconTemplateImageData = UIImage(named: "CallKitIcon")?.pngData()
        provider = CXProvider(configuration: config)
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    static func handle(for agentName: String) -> CXHandle {
        CXHandle(type: .generic, value: agentName)
    }

    // MARK: Reporting to the system

    /// Shows the system incoming call UI. `completion` runs on the main queue.
    func reportIncoming(uuid: UUID, callerName: String, handleValue: String, completion: @escaping @MainActor (Error?) -> Void) {
        let update = CXCallUpdate()
        update.remoteHandle = Self.handle(for: handleValue)
        update.localizedCallerName = callerName
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        provider.reportNewIncomingCall(with: uuid, update: update) { error in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { completion(error) }
            }
        }
    }

    /// Reports a VoIP push that must not ring and ends it at once. PushKit requires a report for every
    /// push; a fresh UUID keeps it apart from any real call. `completion` is the PushKit completion.
    func reportAndEnd(callerName: String, reason: CXCallEndedReason, completion: @escaping () -> Void) {
        let uuid = UUID()
        reportIncoming(uuid: uuid, callerName: callerName, handleValue: callerName) { [provider] _ in
            provider.reportCall(with: uuid, endedAt: Date(), reason: reason)
            completion()
        }
    }

    func reportEnded(uuid: UUID, reason: CXCallEndedReason) {
        provider.reportCall(with: uuid, endedAt: Date(), reason: reason)
    }

    func reportOutgoingStartedConnecting(uuid: UUID) {
        provider.reportOutgoingCall(with: uuid, startedConnectingAt: Date())
    }

    func reportOutgoingConnected(uuid: UUID) {
        provider.reportOutgoingCall(with: uuid, connectedAt: Date())
    }

    func updateCallerName(uuid: UUID, callerName: String) {
        let update = CXCallUpdate()
        update.localizedCallerName = callerName
        provider.reportCall(with: uuid, updated: update)
    }

    // MARK: Requests (in-app buttons go through CallKit so the system UI stays in sync)

    func requestStart(uuid: UUID, handleValue: String) async throws {
        let action = CXStartCallAction(call: uuid, handle: Self.handle(for: handleValue))
        action.isVideo = false
        try await callController.request(CXTransaction(action: action))
    }

    func requestAnswer(uuid: UUID) async throws {
        try await callController.request(CXTransaction(action: CXAnswerCallAction(call: uuid)))
    }

    func requestEnd(uuid: UUID) async throws {
        try await callController.request(CXTransaction(action: CXEndCallAction(call: uuid)))
    }

    func requestMute(uuid: UUID, muted: Bool) async throws {
        try await callController.request(CXTransaction(action: CXSetMutedCallAction(call: uuid, muted: muted)))
    }

    /// Whether CallKit still has this call (ringing, connecting or connected).
    func isKnown(_ uuid: UUID) -> Bool {
        callController.callObserver.calls.contains { $0.uuid == uuid && !$0.hasEnded }
    }
}

// The provider delivers on the main queue (`setDelegate(_:queue: .main)`), so each callback can assume
// main-actor isolation. CallKit actions are not Sendable; they never leave the main actor.
extension CallController: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated {
            log.notice("provider reset")
            delegate?.providerDidReset()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        nonisolated(unsafe) let action = action
        MainActor.assumeIsolated {
            guard let delegate else { return action.fail() }
            delegate.performStart(action)
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        nonisolated(unsafe) let action = action
        MainActor.assumeIsolated {
            guard let delegate else { return action.fail() }
            delegate.performAnswer(action)
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        nonisolated(unsafe) let action = action
        MainActor.assumeIsolated {
            guard let delegate else { return action.fulfill() }
            delegate.performEnd(action)
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        nonisolated(unsafe) let action = action
        MainActor.assumeIsolated {
            guard let delegate else { return action.fail() }
            delegate.performMute(action)
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
        action.fail()
    }

    nonisolated func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
        nonisolated(unsafe) let action = action
        MainActor.assumeIsolated {
            log.warning("CallKit action timed out: \(type(of: action))")
            delegate?.actionTimedOut(action)
        }
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated {
            delegate?.audioSessionDidActivate(audioSession)
        }
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated {
            delegate?.audioSessionDidDeactivate(audioSession)
        }
    }
}
