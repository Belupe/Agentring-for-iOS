import AVFoundation
import LiveKit
import os

/// One LiveKit room for one call; a Room is never reused. CallKit owns the AVAudioSession: LiveKit's
/// automatic session configuration is off and its audio engine only runs between CallKit's
/// `didActivate` and `didDeactivate`.
@MainActor
final class VoiceSession {
    enum Signal: Sendable {
        case agentJoined
        case agentLeft
        case reconnecting
        case reconnected
        /// The room is gone without `close()` being called.
        case disconnected(String)
    }

    /// The relay's LiveKit identity for the agent (`identityOf` in relay/src/routes/calls.ts).
    nonisolated static let agentIdentity = "agent"

    var onSignal: ((Signal) -> Void)?
    private(set) var agentInRoom = false

    private let room: Room
    private let events: RoomEventRelay
    private var closing = false
    private static let log = Logger(subsystem: "dev.agentring", category: "voice")

    init() {
        let events = RoomEventRelay()
        self.events = events
        room = Room(
            delegate: events,
            roomOptions: RoomOptions(
                defaultAudioCaptureOptions: AudioCaptureOptions(
                    echoCancellation: true, autoGainControl: true, noiseSuppression: true, highpassFilter: true),
                adaptiveStream: false,
                dynacast: false))
        events.handler = { [weak self] signal in
            Task { @MainActor in self?.receive(signal) }
        }
    }

    // MARK: Audio session, driven by CallKit

    /// Call once, before any Room exists.
    static func configureForCallKit() {
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        do {
            try AudioManager.shared.setEngineAvailability(.none)
        } catch {
            log.error("engine availability (none) failed: \(error)")
        }
    }

    /// From `provider(_:didActivate:)`. Returns whether the audio engine may run.
    static func audioSessionDidActivate(_ session: AVAudioSession) -> Bool {
        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: bluetoothOptions)
            try AudioManager.shared.setEngineAvailability(.default)
            return true
        } catch {
            log.error("audio activation failed: \(error)")
            return false
        }
    }

    /// From `provider(_:didDeactivate:)`.
    static func audioSessionDidDeactivate() {
        do {
            try AudioManager.shared.setEngineAvailability(.none)
        } catch {
            log.error("engine availability (none) failed: \(error)")
        }
    }

    private static let bluetoothOptions: AVAudioSession.CategoryOptions = [.allowBluetoothHFP]

    // MARK: Room

    /// Warms DNS and TLS to the LiveKit server while the phone rings.
    func prepare(url: String) async {
        try? await room.prepareConnection(url: url)
    }

    /// Joins with the microphone published as part of the connection (listen-only without it).
    func connect(url: String, token: String, withMic: Bool) async throws {
        try await room.connect(url: url, token: token, connectOptions: ConnectOptions(enableMicrophone: withMic))
        // The agent may have joined before us: then there is no participantDidConnect.
        if room.remoteParticipants.keys.contains(where: { $0.stringValue == Self.agentIdentity }) {
            agentInRoom = true
        }
    }

    func setMuted(_ muted: Bool) async {
        do {
            try await room.localParticipant.setMicrophone(enabled: !muted)
        } catch {
            Self.log.error("mute \(muted) failed: \(error)")
        }
    }

    func close() async {
        closing = true
        onSignal = nil
        await room.disconnect()
    }

    private func receive(_ signal: Signal) {
        guard !closing else { return }
        switch signal {
        case .agentJoined: agentInRoom = true
        case .agentLeft: agentInRoom = false
        default: break
        }
        onSignal?(signal)
    }
}

/// LiveKit calls its delegates on its own queues; this forwards them as `Signal`s.
private final class RoomEventRelay: NSObject, RoomDelegate, @unchecked Sendable {
    /// Set once in `VoiceSession.init`, before the room connects.
    var handler: (@Sendable (VoiceSession.Signal) -> Void)?

    func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        if participant.identity?.stringValue == VoiceSession.agentIdentity { handler?(.agentJoined) }
    }

    func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        if participant.identity?.stringValue == VoiceSession.agentIdentity { handler?(.agentLeft) }
    }

    func roomIsReconnecting(_ room: Room) {
        handler?(.reconnecting)
    }

    func roomDidReconnect(_ room: Room) {
        handler?(.reconnected)
    }

    func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        handler?(.disconnected(error.map { "\($0)" } ?? "closed"))
    }
}
