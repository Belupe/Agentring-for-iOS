import AgentringKit
import AVFoundation
import CallKit
import Foundation
import Observation
import os
import UIKit
import UserNotifications

/// The one call: ringing, answering, calling the agent, joining a group call in progress, the voice
/// session and hanging up. Invites arrive by VoIP push or WebSocket; both are de-duplicated by call id.
/// Every CallKit action goes through `CallController`, so the system UI and this state agree.
@MainActor @Observable
final class CallCoordinator {
    static let shared = CallCoordinator()

    enum Phase: Equatable, Sendable {
        case idle
        case incoming(callID: String)
        case outgoing(callID: String)
        case connecting(callID: String)
        case active(callID: String)
        case ended(reason: String)
    }

    /// What the call screen shows. Kept through `.ended` so the screen can still name the agent.
    struct CallInfo: Equatable, Sendable {
        let callID: String
        var agentName: String
        var reason: String
        var urgent: Bool
    }

    private(set) var phase: Phase = .idle
    private(set) var isMuted = false
    private(set) var isSpeaker = false
    /// Another phone is on an agent call this phone is not on, and may join.
    private(set) var joinableCallID: String?
    /// Why "Call agent" failed, for Home. No call screen opens in that case.
    var lastError: String?
    private(set) var info: CallInfo?
    /// When audio started, for the in-call timer.
    private(set) var connectedAt: Date?
    private(set) var isReconnecting = false
    /// `POST /v1/calls` is in flight, with no call to show yet.
    private(set) var isPlacingCall = false
    /// CallKit never activated the audio session: the call is up but silent.
    private(set) var audioFailed = false

    private enum Origin { case incoming, outgoing, join }

    private struct Current {
        let callID: String
        let uuid: UUID
        let origin: Origin
        var expiresAt: Int64?
        /// CallKit knows the call (reported or started), so ending it must go through CallKit.
        var inCallKit = false
        var inRoom = false
    }

    @ObservationIgnored private var current: Current?
    @ObservationIgnored private var session: VoiceSession?
    @ObservationIgnored private var callTasks: [Task<Void, Never>] = []
    @ObservationIgnored private var endedTask: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    /// Calls already rung or placed, so a second copy of an invite (push and WebSocket) never rings again.
    @ObservationIgnored private var seen: [String] = []
    @ObservationIgnored private var pendingSocketInvites: Set<String> = []
    @ObservationIgnored private var uuidAttempts: [String: Int] = [:]
    @ObservationIgnored private var joinableCall: Call?
    @ObservationIgnored private var routeObserver: NSObjectProtocol?
    @ObservationIgnored private var audioActive = false
    @ObservationIgnored private var joinCheck: Task<Void, Never>?

    @ObservationIgnored private let controller = CallController.shared
    @ObservationIgnored private let log = Logger(subsystem: "dev.agentring", category: "calls")

    private static let clockSkewMs: Int64 = 5_000
    private static let pollInterval: Duration = .seconds(2)
    private static let outgoingGiveUp: TimeInterval = 75
    private static let endedLinger: Duration = .seconds(2)
    private static let audioActivationGrace: Duration = .seconds(5)
    private static let answerRetryDelays: [TimeInterval] = [0.5, 1, 2]
    /// For the in-app Answer fallback, which has no CallKit action to take a deadline from.
    private static let answerRetryWindow: TimeInterval = 10
    private static let lastLiveKitURLKey = "calls.lastLiveKitURL"
    private static let joinCategory = "CALL_JOIN"

    private init() {
        VoiceSession.configureForCallKit()
        controller.delegate = self
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.syncSpeakerFromRoute() }
        }
    }

    // MARK: - VoIP push

    /// PushKit entry. Every path reports a call to CallKit before `completion` runs; iOS stops delivering
    /// VoIP pushes to an app that skips the report.
    func handleVoIPPush(_ payload: [AnyHashable: Any], completion: @escaping () -> Void) {
        // The push can wake the app before first unlock; PairingStore loaded at launch may be empty then.
        PairingStore.shared.reloadIfNeeded()
        guard let pairing = PairingStore.shared.current else {
            log.error("VoIP push while unpaired or with the keychain locked")
            controller.reportAndEnd(callerName: "agentring", reason: .failed, completion: completion)
            return
        }
        let event: Event
        switch PushVerifier.check(PushVerifier.signedFields(payload), pushSecret: pairing.pushSecret, relayID: pairing.relayID) {
        case .success(let e):
            event = e
        case .failure(let rejection):
            log.error("VoIP push rejected: \(String(describing: rejection))")
            controller.reportAndEnd(callerName: pairing.agentName, reason: .failed, completion: completion)
            return
        }
        guard case .callInvite(let invite) = event, invite.direction == .agentToUser else {
            log.error("VoIP push carried \(event.type), not an agent call invite")
            controller.reportAndEnd(callerName: pairing.agentName, reason: .failed, completion: completion)
            handle(event)
            return
        }
        if Self.nowMs > invite.expiresAt + Self.clockSkewMs {
            log.notice("late VoIP push for \(invite.callID)")
            markSeen(invite.callID)
            controller.reportAndEnd(callerName: invite.agentName, reason: .unanswered, completion: completion)
            return
        }
        if seen.contains(invite.callID) {
            if let cur = current, cur.callID == invite.callID, cur.inCallKit {
                // Same UUID again: CallKit answers callUUIDAlreadyExists and the screen does not change.
                controller.reportIncoming(uuid: cur.uuid, callerName: Self.callerLine(invite), handleValue: invite.agentName) { _ in
                    completion()
                }
            } else {
                controller.reportAndEnd(callerName: invite.agentName, reason: .unanswered, completion: completion)
            }
            return
        }
        if current != nil {
            log.notice("already on a call; not ringing \(invite.callID)")
            markSeen(invite.callID)
            controller.reportAndEnd(callerName: invite.agentName, reason: .unanswered, completion: completion)
            return
        }
        ring(invite, pushCompletion: completion)
    }

    // MARK: - Incoming

    private func ring(_ invite: CallInvite, pushCompletion: (() -> Void)?) {
        markSeen(invite.callID)
        if joinableCallID != invite.callID { clearJoinable() }
        beginCall()
        let uuid = nextUUID(invite.callID)
        current = Current(callID: invite.callID, uuid: uuid, origin: .incoming, expiresAt: invite.expiresAt, inCallKit: true)
        info = CallInfo(callID: invite.callID, agentName: invite.agentName, reason: invite.reason, urgent: invite.priority == .urgent)
        phase = .incoming(callID: invite.callID)
        controller.reportIncoming(uuid: uuid, callerName: Self.callerLine(invite), handleValue: invite.agentName) { [weak self] error in
            pushCompletion?()
            guard let self else { return }
            if let error {
                // Do Not Disturb or the block list filtered it: nothing rang.
                self.log.notice("CallKit refused \(invite.callID): \(error.localizedDescription)")
                self.drop(invite.callID)
                return
            }
            self.startRinging(invite)
        }
    }

    private func startRinging(_ invite: CallInvite) {
        let callID = invite.callID
        guard phase == .incoming(callID: callID), let api = makeAPI() else { return }
        EventSync.shared.start()
        track(Task {
            for _ in 0..<2 {
                do {
                    try await api.reportRinging(callID: callID)
                    return
                } catch {
                    self.log.warning("ringing report failed: \(error.localizedDescription)")
                }
            }
        })
        track(Task { await self.pollRinging(callID, api: api) })
        track(Task { await self.ringTimeout(callID, expiresAt: invite.expiresAt, api: api) })
        // Build the WebRTC stack and warm the connection while the user decides.
        let s = VoiceSession()
        session = s
        if let url = UserDefaults.standard.string(forKey: Self.lastLiveKitURLKey) {
            track(Task { await s.prepare(url: url) })
        }
    }

    /// Backup for the WebSocket and background pushes, which are best-effort on iOS.
    private func pollRinging(_ callID: String, api: RelayAPI) async {
        while !Task.isCancelled {
            try? await Task.sleep(for: Self.pollInterval)
            guard !Task.isCancelled, phase == .incoming(callID: callID) else { return }
            let call: Call
            do {
                call = try await api.call(id: callID)
            } catch let e as RelayAPIError where e.status == 404 || e.status == 403 {
                finish(callID, message: CallStrings.unavailable, cxReason: .failed)
                return
            } catch {
                continue
            }
            guard phase == .incoming(callID: callID) else { return }
            switch call.state {
            case .missed: finish(callID, message: CallStrings.missed, cxReason: .unanswered)
            case .canceled, .ended: finish(callID, message: CallStrings.missed, cxReason: .remoteEnded)
            case .declined: finish(callID, message: CallStrings.missed, cxReason: .declinedElsewhere)
            default: continue
            }
        }
    }

    /// Never rings past the relay's deadline, even if `call.missed` never arrives.
    private func ringTimeout(_ callID: String, expiresAt: Int64, api: RelayAPI) async {
        let wait = max(0, expiresAt - Self.nowMs + 2_000)
        try? await Task.sleep(for: .milliseconds(wait))
        guard !Task.isCancelled, phase == .incoming(callID: callID) else { return }
        finish(callID, message: CallStrings.missed, cxReason: .unanswered)
        // Another phone may have answered: then offer to join instead. A new task, because finish
        // cancelled this one.
        Task { if let call = try? await api.call(id: callID) { await self.offerJoin(call) } }
    }

    /// In-app Answer button. Goes through CallKit so the system UI follows.
    func answer() {
        guard let cur = current, phase == .incoming(callID: cur.callID) else { return }
        Task {
            do {
                try await controller.requestAnswer(uuid: cur.uuid)
            } catch {
                log.error("answer request failed: \(error.localizedDescription)")
                answerCall(action: nil)
            }
        }
    }

    private func answerCall(action: CXAnswerCallAction?) {
        guard let cur = current, phase == .incoming(callID: cur.callID), let api = makeAPI() else {
            action?.fail()
            return
        }
        let callID = cur.callID
        cancelCallTasks()
        phase = .connecting(callID: callID)
        track(Task {
            let joined: CallWithJoin
            do {
                let deadline = action?.timeoutDate ?? Date().addingTimeInterval(Self.answerRetryWindow)
                joined = try await Self.acceptOrJoin(api, callID: callID, deadline: deadline)
            } catch {
                log.error("accept failed: \(error.localizedDescription)")
                action?.fail()
                finish(callID, message: Self.answerErrorMessage(error), cxReason: .failed)
                return
            }
            guard isCurrent(callID) else {
                // Hung up while the relay answered: leave again so the relay does not count this phone in.
                action?.fail()
                Task { _ = try? await api.endCall(id: callID) }
                return
            }
            action?.fulfill()
            updateInfo(from: joined.call)
            await connect(callID, join: joined.join)
        })
    }

    /// Retries a network drop (Wi-Fi to 5G) until `deadline`. Repeating is safe: if the first accept got
    /// through, the relay treats the next one as a rejoin.
    private static func acceptOrJoin(_ api: RelayAPI, callID: String, deadline: Date) async throws -> CallWithJoin {
        for delay in answerRetryDelays {
            do {
                return try await acceptOnce(api, callID: callID)
            } catch let e as URLError where e.code != .cancelled && Date().addingTimeInterval(delay) < deadline {
                try await Task.sleep(for: .seconds(delay))
            }
        }
        return try await acceptOnce(api, callID: callID)
    }

    /// Accept while ringing; if the ring window closed meanwhile, join instead (group-call rules).
    private static func acceptOnce(_ api: RelayAPI, callID: String) async throws -> CallWithJoin {
        do {
            return try await api.acceptCall(id: callID)
        } catch let e as RelayAPIError where e.code == "invalid_state" {
            return try await api.joinCall(id: callID)
        }
    }

    // MARK: - Outgoing ("Call agent")

    func startOutgoingCall(reason: String?) async {
        // A second tap before the relay answers would only get 409 busy for our own call.
        guard !isPlacingCall else { return }
        isPlacingCall = true
        defer { isPlacingCall = false }
        lastError = nil
        if current != nil {
            switch phase {
            case .outgoing, .active: return
            default:
                lastError = CallStrings.busy
                return
            }
        }
        guard let api = makeAPI() else {
            lastError = CallStrings.notPaired
            return
        }
        let created: CallWithJoin
        do {
            created = try await api.createCall(reason: reason)
        } catch {
            log.error("create call failed: \(error.localizedDescription)")
            lastError = Self.outgoingErrorMessage(error)
            return
        }
        let call = created.call
        let callID = call.callID
        guard current == nil else {
            // An agent call came in meanwhile: give up ours.
            _ = try? await api.endCall(id: callID)
            lastError = CallStrings.busy
            return
        }
        markSeen(callID)
        clearJoinable()
        beginCall()
        let uuid = nextUUID(callID)
        current = Current(callID: callID, uuid: uuid, origin: .outgoing)
        info = CallInfo(callID: callID, agentName: call.agentName, reason: call.reason ?? "", urgent: call.priority == .urgent)
        phase = .outgoing(callID: callID)
        EventSync.shared.start()
        do {
            try await controller.requestStart(uuid: uuid, handleValue: call.agentName)
        } catch {
            log.error("CallKit refused the outgoing call: \(error.localizedDescription)")
            _ = try? await api.endCall(id: callID)
            drop(callID)
            lastError = CallStrings.failed
            return
        }
        // Hung up while CallKit was starting the call: the start went through after the teardown.
        guard isCurrent(callID) else { return controller.reportEnded(uuid: uuid, reason: .remoteEnded) }
        track(Task { await self.connect(callID, join: created.join) })
        track(Task { await self.pollOutgoing(callID, api: api) })
    }

    /// Events of calls to the agent are not pushed, and the socket may be down.
    private func pollOutgoing(_ callID: String, api: RelayAPI) async {
        let deadline = Date().addingTimeInterval(Self.outgoingGiveUp)
        while !Task.isCancelled {
            try? await Task.sleep(for: Self.pollInterval)
            guard !Task.isCancelled, phase == .outgoing(callID: callID) else { return }
            if Date() > deadline {
                // The relay's ring timer should have ended it long ago.
                _ = try? await api.endCall(id: callID)
                finish(callID, message: CallStrings.agentNoAnswer, cxReason: .unanswered)
                return
            }
            guard let call = try? await api.call(id: callID) else { continue }
            outgoingState(callID, call.state)
        }
    }

    private func outgoingState(_ callID: String, _ state: CallState) {
        guard phase == .outgoing(callID: callID) else { return }
        switch state {
        case .active: agentAnswered(callID)
        case .declined: finish(callID, message: CallStrings.agentDeclined, cxReason: .remoteEnded)
        case .missed: finish(callID, message: CallStrings.agentNoAnswer, cxReason: .unanswered)
        case .canceled, .ended: finish(callID, message: CallStrings.callEnded, cxReason: .remoteEnded)
        default: break
        }
    }

    private func agentAnswered(_ callID: String) {
        guard phase == .outgoing(callID: callID), let cur = current else { return }
        log.info("the agent answered \(callID)")
        if cur.inRoom { goActive() } else { phase = .connecting(callID: callID) }
    }

    // MARK: - Join a group call in progress

    func join(callID: String) async {
        if let cur = current {
            if cur.callID == callID, phase == .incoming(callID: callID) { answer() }
            return
        }
        guard let pairing = Self.pairing() else { return }
        let api = pairing.api()
        let known = joinableCall?.callID == callID ? joinableCall : nil
        markSeen(callID) // a replayed invite must not ring now
        clearJoinable()
        beginCall()
        let uuid = nextUUID(callID)
        current = Current(callID: callID, uuid: uuid, origin: .join)
        info = CallInfo(callID: callID, agentName: known?.agentName ?? pairing.agentName,
                        reason: known?.reason ?? "", urgent: known?.priority == .urgent)
        phase = .connecting(callID: callID)
        let joined: CallWithJoin
        do {
            joined = try await api.joinCall(id: callID)
        } catch {
            log.error("join failed: \(error.localizedDescription)")
            let over = (error as? RelayAPIError)?.code == "call_ended"
            finish(callID, message: over ? CallStrings.unavailable : CallStrings.failed, cxReason: nil)
            if !over { recheckJoinable(callID) }
            return
        }
        guard isCurrent(callID) else {
            // Hung up before the relay answered: leave again.
            if let call = try? await api.endCall(id: callID) { await offerJoin(call) }
            return
        }
        updateInfo(from: joined.call)
        do {
            try await controller.requestStart(uuid: uuid, handleValue: joined.call.agentName)
        } catch {
            log.error("CallKit refused the join: \(error.localizedDescription)")
            _ = try? await api.endCall(id: callID)
            finish(callID, message: CallStrings.failed, cxReason: nil)
            return
        }
        guard isCurrent(callID) else { return controller.reportEnded(uuid: uuid, reason: .remoteEnded) }
        track(Task { await self.connect(callID, join: joined.join) })
    }

    /// Asks the relay for the open call (`active_call`), e.g. when the app comes to the foreground.
    func refreshJoinable() async {
        guard let api = makeAPI(), let status = try? await api.status() else { return }
        if let call = status.activeCall {
            await offerJoin(call)
        } else {
            clearJoinable()
        }
    }

    /// Offers "Join" for `call` if it is an agent call in progress and this phone is not on it.
    private func offerJoin(_ call: Call) async {
        guard call.isJoinable else {
            if joinableCallID == call.callID { clearJoinable() }
            return
        }
        if current?.callID == call.callID { return }
        let isNew = joinableCallID != call.callID
        joinableCall = call
        joinableCallID = call.callID
        if isNew, UIApplication.shared.applicationState != .active {
            await postJoinNotification(call)
        }
    }

    private func recheckJoinable(_ callID: String) {
        guard let api = makeAPI() else { return }
        joinCheck = Task {
            if let call = try? await api.call(id: callID) { await offerJoin(call) }
        }
    }

    func joinCheckFinished() async {
        await joinCheck?.value
    }

    private func clearJoinable() {
        if let id = joinableCallID {
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.joinNotificationID(id)])
        }
        joinableCall = nil
        joinableCallID = nil
    }

    private func postJoinNotification(_ call: Call) async {
        let content = UNMutableNotificationContent()
        content.title = CallStrings.joinTitle(call.agentName)
        if let reason = call.reason, !reason.isEmpty {
            content.body = reason
        } else {
            content.body = CallStrings.joinBody
        }
        content.categoryIdentifier = Self.joinCategory
        content.threadIdentifier = "calls"
        content.userInfo = ["call_id": call.callID]
        let request = UNNotificationRequest(identifier: Self.joinNotificationID(call.callID), content: content, trigger: nil)
        do {
            try await UNUserNotificationCenter.current().add(request)
        } catch {
            log.error("join notification failed: \(error.localizedDescription)")
        }
    }

    private static func joinNotificationID(_ callID: String) -> String { "call-join-\(callID)" }

    // MARK: - Voice session

    private func connect(_ callID: String, join: JoinInfo) async {
        guard (try? RelayURLPolicy.checkLiveKit(join.livekitURL)) != nil else {
            log.error("refusing LiveKit URL from the relay")
            if let api = makeAPI() { _ = try? await api.endCall(id: callID) }
            finish(callID, message: CallStrings.failed, cxReason: .failed)
            return
        }
        UserDefaults.standard.set(join.livekitURL, forKey: Self.lastLiveKitURLKey)
        let s = session ?? VoiceSession()
        session = s
        s.onSignal = { [weak self] signal in self?.voiceSignal(signal, callID: callID) }
        let withMic = await Self.microphoneAllowed()
        // Hung up during the permission dialog: connecting now would leave a live room with an open mic.
        guard isCurrent(callID), session === s else { return }
        do {
            try await s.connect(url: join.livekitURL, token: join.livekitToken, withMic: withMic)
        } catch {
            guard isCurrent(callID), session === s else {
                await s.close()
                return
            }
            log.error("LiveKit connect failed: \(error.localizedDescription)")
            let api = makeAPI()
            finish(callID, message: CallStrings.failed, cxReason: .failed)
            Task { if let call = try? await api?.endCall(id: callID) { await self.offerJoin(call) } }
            return
        }
        // The teardown's close may have run before the connection finished.
        guard isCurrent(callID), session === s else {
            await s.close()
            return
        }
        current?.inRoom = true
        track(Task { await self.audioWatchdog(callID) })
        if isMuted { await s.setMuted(true) }
        switch phase {
        case .connecting: goActive()
        // Calling the agent: stay on "Calling…" until it picks up, unless it already did.
        case .outgoing: if s.agentInRoom { agentAnswered(callID) }
        default: break
        }
    }

    /// Only CallKit's `didActivate` starts the audio engine. Without it the call looks live but is
    /// silent; the user decides whether to hang up, since relay and agent see a healthy call.
    private func audioWatchdog(_ callID: String) async {
        try? await Task.sleep(for: Self.audioActivationGrace)
        guard !Task.isCancelled, isCurrent(callID), current?.inCallKit == true, !audioActive else { return }
        log.error("CallKit did not activate the audio session for \(callID)")
        audioFailed = true
    }

    private func goActive() {
        guard let cur = current else { return }
        phase = .active(callID: cur.callID)
        connectedAt = Date()
        isReconnecting = false
        if cur.origin != .incoming { controller.reportOutgoingConnected(uuid: cur.uuid) }
    }

    private func voiceSignal(_ signal: VoiceSession.Signal, callID: String) {
        guard isCurrent(callID) else { return }
        switch signal {
        case .agentJoined:
            if current?.inRoom == true { agentAnswered(callID) }
        case .agentLeft:
            guard phase == .active(callID: callID) || phase == .connecting(callID: callID) else { return }
            let api = makeAPI()
            finish(callID, message: CallStrings.agentHungUp, cxReason: .remoteEnded)
            Task { _ = try? await api?.endCall(id: callID) }
        case .reconnecting:
            isReconnecting = true
        case .reconnected:
            isReconnecting = false
        case .disconnected(let why):
            log.notice("voice session gone: \(why)")
            let calling = phase == .outgoing(callID: callID)
            let api = makeAPI()
            finish(callID, message: calling ? CallStrings.failed : CallStrings.connectionLost, cxReason: .failed)
            // Others may still be talking: offer to rejoin.
            Task { if let call = try? await api?.endCall(id: callID) { await self.offerJoin(call) } }
        }
    }

    private static func microphoneAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .undetermined:
            // Woken in the background by CallKit the prompt cannot show: go on listen-only.
            guard UIApplication.shared.applicationState == .active else { return false }
            return await AVAudioApplication.requestRecordPermission()
        default:
            return false
        }
    }

    // MARK: - Controls

    func hangUp() {
        guard let cur = current else {
            if case .ended = phase { dismissEnded() }
            return
        }
        guard cur.inCallKit else {
            endLocally(cur.callID)
            return
        }
        Task {
            do {
                try await controller.requestEnd(uuid: cur.uuid)
            } catch {
                log.error("end request failed: \(error.localizedDescription)")
                controller.reportEnded(uuid: cur.uuid, reason: .failed)
                endLocally(cur.callID)
            }
        }
    }

    func setMuted(_ on: Bool) {
        guard let cur = current, cur.inCallKit else {
            applyMute(on)
            return
        }
        Task {
            do {
                try await controller.requestMute(uuid: cur.uuid, muted: on)
            } catch {
                applyMute(on)
            }
        }
    }

    func setSpeaker(_ on: Bool) {
        isSpeaker = on
        applySpeaker()
    }

    private func applyMute(_ on: Bool) {
        isMuted = on
        if let s = session, current?.inRoom == true {
            Task { await s.setMuted(on) }
        }
    }

    private func applySpeaker() {
        do {
            try AVAudioSession.sharedInstance().overrideOutputAudioPort(isSpeaker ? .speaker : .none)
        } catch {
            log.error("speaker override failed: \(error.localizedDescription)")
        }
    }

    /// Keeps the speaker toggle honest when the route changes elsewhere (CallKit UI, Bluetooth).
    private func syncSpeakerFromRoute() {
        guard current != nil else { return }
        let onSpeaker = AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
        if onSpeaker != isSpeaker { isSpeaker = onSpeaker }
    }

    /// The user ended the call (in-app or system UI): tell the relay, then tear down.
    private func endLocally(_ callID: String) {
        guard let api = makeAPI() else {
            finish(callID, message: CallStrings.callEnded, cxReason: nil)
            return
        }
        if phase == .incoming(callID: callID) {
            // If another phone is already on the call, this one can still join it later.
            Task { if let call = try? await api.declineCall(id: callID) { await self.offerJoin(call) } }
            finish(callID, message: CallStrings.declined, cxReason: nil)
        } else {
            // While calling the agent this cancels the call (relay: `canceled`); in a group call the
            // others stay on, so this phone can rejoin.
            Task { if let call = try? await api.endCall(id: callID) { await self.offerJoin(call) } }
            finish(callID, message: CallStrings.callEnded, cxReason: nil)
        }
    }

    // MARK: - Relay events (WebSocket and background pushes)

    /// Call events from EventSync (WebSocket and verified background pushes), already de-duplicated.
    func handle(_ e: Event) {
        switch e {
        case .callInvite(let invite):
            inviteFromSocket(invite)
        case .callAccept(let a):
            if let cur = current, cur.callID == a.callID {
                if cur.origin == .outgoing, a.by == .agent { outgoingState(a.callID, .active) }
                return
            }
            // Another phone answered or joined an agent call: offer to join it.
            guard a.by == .user, a.deviceID != Self.pairing()?.deviceID, joinableCallID != a.callID else { return }
            recheckJoinable(a.callID)
        case .callDecline(let a):
            if current?.callID == a.callID, current?.origin == .outgoing, a.by == .agent {
                outgoingState(a.callID, .declined)
            }
        case .callEnd(let end):
            if joinableCallID == end.callID { clearJoinable() }
            guard current?.callID == end.callID else { return }
            switch phase {
            case .incoming: finish(end.callID, message: CallStrings.missed, cxReason: .remoteEnded)
            case .outgoing: finish(end.callID, message: CallStrings.callEnded, cxReason: .remoteEnded)
            case .connecting, .active: finish(end.callID, message: CallStrings.agentHungUp, cxReason: .remoteEnded)
            default: break
            }
        case .callMissed(let missed):
            if joinableCallID == missed.callID { clearJoinable() }
            guard current?.callID == missed.callID else { return }
            switch phase {
            case .incoming: finish(missed.callID, message: CallStrings.missed, cxReason: .unanswered)
            case .outgoing: finish(missed.callID, message: CallStrings.agentNoAnswer, cxReason: .unanswered)
            default: break
            }
        default:
            break
        }
    }

    /// An invite on the WebSocket, usually while the app is open. A replay can carry a call that was
    /// answered or canceled since, so the relay is asked first. The VoIP push for the same call wins if
    /// it arrives meanwhile.
    private func inviteFromSocket(_ invite: CallInvite) {
        let callID = invite.callID
        guard invite.direction == .agentToUser, !seen.contains(callID), current == nil,
              Self.nowMs <= invite.expiresAt + Self.clockSkewMs,
              !pendingSocketInvites.contains(callID), let api = makeAPI()
        else { return }
        pendingSocketInvites.insert(callID)
        Task {
            defer { pendingSocketInvites.remove(callID) }
            guard let call = try? await api.call(id: callID), call.isRinging,
                  !seen.contains(callID), current == nil
            else { return }
            ring(invite, pushCompletion: nil)
        }
    }

    // MARK: - Teardown

    private func finish(_ callID: String, message: String, cxReason: CXCallEndedReason?) {
        guard let cur = current, cur.callID == callID else { return }
        log.info("call \(callID) finished: \(message)")
        if let cxReason, cur.inCallKit { controller.reportEnded(uuid: cur.uuid, reason: cxReason) }
        tearDown()
        phase = .ended(reason: message)
        let gen = generation
        endedTask = Task {
            try? await Task.sleep(for: Self.endedLinger)
            guard !Task.isCancelled, generation == gen, current == nil, case .ended = phase else { return }
            phase = .idle
            info = nil
        }
    }

    /// Ends a call that never showed (CallKit refused it): straight back to idle.
    private func drop(_ callID: String) {
        guard current?.callID == callID else { return }
        tearDown()
        phase = .idle
        info = nil
    }

    private func dismissEnded() {
        endedTask?.cancel()
        phase = .idle
        info = nil
    }

    private func tearDown() {
        cancelCallTasks()
        if let s = session {
            session = nil
            Task { await s.close() }
        }
        current = nil
        connectedAt = nil
        isReconnecting = false
        audioFailed = false
    }

    private func beginCall() {
        endedTask?.cancel()
        generation += 1
        isMuted = false
        isSpeaker = false
        isReconnecting = false
        connectedAt = nil
    }

    // MARK: - Helpers

    private func isCurrent(_ callID: String) -> Bool { current?.callID == callID }

    private func track(_ task: Task<Void, Never>) { callTasks.append(task) }

    private func cancelCallTasks() {
        callTasks.forEach { $0.cancel() }
        callTasks.removeAll()
    }

    private func markSeen(_ callID: String) {
        guard !seen.contains(callID) else { return }
        seen.append(callID)
        if seen.count > 50 { seen.removeFirst(seen.count - 50) }
    }

    private func nextUUID(_ callID: String) -> UUID {
        let attempt = uuidAttempts[callID, default: -1] + 1
        uuidAttempts[callID] = attempt
        if uuidAttempts.count > 50, let stale = uuidAttempts.keys.first(where: { $0 != callID }) {
            uuidAttempts.removeValue(forKey: stale)
        }
        return CallUUID.make(callID: callID, attempt: attempt)
    }

    private func updateInfo(from call: Call) {
        guard var i = info, i.callID == call.callID else { return }
        i.agentName = call.agentName
        if let reason = call.reason, !reason.isEmpty { i.reason = reason }
        i.urgent = call.priority == .urgent
        info = i
    }

    private static func pairing() -> Pairing? {
        PairingStore.shared.current ?? PairingStore.load()
    }

    private func makeAPI() -> RelayAPI? { Self.pairing()?.api() }

    private static var nowMs: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    /// The CallKit caller line: agent name, then the reason, with "Urgent: " for urgent calls.
    private static func callerLine(_ invite: CallInvite) -> String {
        let reason = invite.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail: String
        if invite.priority == .urgent {
            detail = reason.isEmpty ? CallStrings.urgent : CallStrings.urgentLine(reason)
        } else {
            detail = reason
        }
        return detail.isEmpty ? invite.agentName : "\(invite.agentName) · \(detail)"
    }

    private static func outgoingErrorMessage(_ error: Error) -> String {
        if let e = error as? RelayAPIError {
            switch e.code {
            case "agent_offline": return CallStrings.agentOffline
            case "busy": return CallStrings.busy
            case "calls_unavailable": return CallStrings.callsUnavailable
            default: return e == .notPaired ? CallStrings.notPaired : CallStrings.failed
            }
        }
        return error is URLError ? CallStrings.relayUnreachable : CallStrings.failed
    }

    private static func answerErrorMessage(_ error: Error) -> String {
        switch (error as? RelayAPIError)?.code {
        case "invalid_state", "call_ended": CallStrings.unavailable
        default: CallStrings.failed
        }
    }
}

// MARK: - CallKit provider callbacks

extension CallCoordinator: CallControllerDelegate {
    func performStart(_ action: CXStartCallAction) {
        guard let cur = current, cur.uuid == action.callUUID else {
            action.fail()
            return
        }
        action.fulfill()
        current?.inCallKit = true
        controller.reportOutgoingStartedConnecting(uuid: cur.uuid)
        if let info { controller.updateCallerName(uuid: cur.uuid, callerName: info.agentName) }
    }

    func performAnswer(_ action: CXAnswerCallAction) {
        guard current?.uuid == action.callUUID else {
            action.fail()
            return
        }
        answerCall(action: action)
    }

    func performEnd(_ action: CXEndCallAction) {
        if let cur = current, cur.uuid == action.callUUID {
            endLocally(cur.callID)
        }
        action.fulfill()
    }

    func performMute(_ action: CXSetMutedCallAction) {
        guard current?.uuid == action.callUUID else {
            action.fail()
            return
        }
        applyMute(action.isMuted)
        action.fulfill()
    }

    func audioSessionDidActivate(_ session: AVAudioSession) {
        audioActive = VoiceSession.audioSessionDidActivate(session)
        if audioActive { audioFailed = false }
        applySpeaker()
    }

    func audioSessionDidDeactivate(_ session: AVAudioSession) {
        audioActive = false
        VoiceSession.audioSessionDidDeactivate()
    }

    func providerDidReset() {
        audioActive = false
        VoiceSession.audioSessionDidDeactivate()
        guard let cur = current else { return }
        let api = makeAPI()
        finish(cur.callID, message: CallStrings.failed, cxReason: nil)
        Task { _ = try? await api?.endCall(id: cur.callID) }
    }

    func actionTimedOut(_ action: CXAction) {
        guard let cur = current, action is CXAnswerCallAction || action is CXStartCallAction else { return }
        let api = makeAPI()
        finish(cur.callID, message: CallStrings.failed, cxReason: .failed)
        Task { _ = try? await api?.endCall(id: cur.callID) }
    }
}

#if DEBUG
extension CallCoordinator {
    /// UI tests only: shows the call screen as a connected call, without CallKit or LiveKit.
    func showPreviewCall(agentName: String, reason: String) {
        info = CallInfo(callID: "call_preview", agentName: agentName, reason: reason, urgent: false)
        connectedAt = Date().addingTimeInterval(-74)
        phase = .active(callID: "call_preview")
    }
}
#endif
