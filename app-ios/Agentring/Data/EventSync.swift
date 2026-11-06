import AgentringKit
import Foundation
import Observation
import OSLog

/// Bridges the relay's event stream to the stores. Owns the RelaySocket while the app is in the
/// foreground (or a call needs it), persists the last seq, and de-duplicates events by id because
/// the same event can arrive by WebSocket, by replay after a reconnect and by push.
@MainActor @Observable final class EventSync {
    static let shared = EventSync()

    enum SocketState: String, Sendable {
        case stopped, connecting, connected
    }

    private(set) var socketState: SocketState = .stopped
    var connected: Bool { socketState == .connected }
    /// Last known presence of the agent daemon. Only meaningful while `connected`.
    private(set) var agentOnline = false
    /// Highest relay seq applied from the stream; the next socket resumes after it.
    private(set) var lastSeq: Int64

    private var socket: RelaySocket?
    private var pump: Task<Void, Never>?
    private var subscribers: [UUID: AsyncStream<Event>.Continuation] = [:]
    private var seenIDs: [String] = []
    private var seenSet: Set<String> = []
    private let defaults = UserDefaults.standard
    private static let log = Logger(subsystem: "dev.agentring", category: "sync")
    private static let seenLimit = 512

    private init() {
        lastSeq = Int64(defaults.integer(forKey: Keys.lastSeq))
    }

    // MARK: - Lifecycle

    /// Opens the socket if paired and not already open.
    func start() {
        PairingStore.shared.reloadIfNeeded()
        guard socket == nil, let pairing = PairingStore.shared.current else { return }
        let s = RelaySocket(baseURL: pairing.relayURL, token: pairing.deviceJWT, afterSeq: lastSeq,
                            userAgent: "agentring-ios/\(SharedConfig.appVersion)")
        socket = s
        socketState = .connecting
        pump = Task { [weak self] in
            for await e in s.events {
                guard let self else { return }
                self.handleSocket(e, from: s)
            }
        }
        Task { await s.start() }
    }

    func stop() {
        guard let s = socket else { return }
        socket = nil
        pump?.cancel()
        pump = nil
        socketState = .stopped
        Task { await s.stop() }
    }

    /// The defaults read as empty before first unlock, which would replay the whole event log.
    func reloadSeq() {
        lastSeq = max(lastSeq, Int64(defaults.integer(forKey: Keys.lastSeq)))
    }

    /// Forgets the seq and seen ids; used when unpairing.
    func reset() {
        stop()
        lastSeq = 0
        defaults.removeObject(forKey: Keys.lastSeq)
        seenIDs.removeAll()
        seenSet.removeAll()
        agentOnline = false
    }

    /// Every live or replayed event after de-duplication, for any subscriber.
    func events() -> AsyncStream<Event> {
        let (stream, continuation) = AsyncStream.makeStream(of: Event.self, bufferingPolicy: .bufferingNewest(64))
        let id = UUID()
        subscribers[id] = continuation
        continuation.onTermination = { _ in
            Task { @MainActor in EventSync.shared.subscribers[id] = nil }
        }
        return stream
    }

    /// Events that arrived by push. They do not move `lastSeq`: the stream may still be behind them.
    func ingest(_ e: Event) {
        dispatch(e)
    }

    /// `ingest` for the background push handler: iOS may suspend the app as soon as that returns, so
    /// this waits for what the event set off.
    func ingestInBackground(_ e: Event) async {
        dispatch(e)
        await CallCoordinator.shared.joinCheckFinished()
    }

    // MARK: - Socket

    private func handleSocket(_ e: SocketEvent, from s: RelaySocket) {
        guard s === socket else { return }
        switch e {
        case .connected:
            socketState = .connected
            Task { await afterConnect() }
        case .disconnected:
            socketState = .connecting
        case .event(let event):
            if let seq = event.seq {
                lastSeq = max(lastSeq, seq)
                defaults.set(Int(lastSeq), forKey: Keys.lastSeq)
            }
            // ws.hello can report a shorter log after a relay reset: follow it down.
            if case .wsHello(let hello) = event, hello.lastSeq < lastSeq {
                lastSeq = hello.lastSeq
                defaults.set(Int(lastSeq), forKey: Keys.lastSeq)
            }
            dispatch(event)
        case .unauthorized:
            Self.log.warning("relay rejected the device credentials")
            stop()
            AppModel.shared.handleRevoked()
        }
    }

    /// Catches up after (re)connecting: messages, presence, a call this phone could join, the outbox.
    private func afterConnect() async {
        guard let pairing = PairingStore.shared.current else { return }
        let api = pairing.api()
        do {
            let status = try await api.status()
            agentOnline = status.agentOnline
            PairingStore.shared.updateAgentName(status.agentName)
            try await MessageStore.shared.refresh(api: api)
        } catch let e as RelayAPIError where e.isUnauthorized {
            stop()
            AppModel.shared.handleRevoked()
            return
        } catch {
            Self.log.error("catch-up failed: \(error.localizedDescription, privacy: .public)")
        }
        await CallCoordinator.shared.refreshJoinable()
        await MessageStore.shared.flushOutbox(api: api)
        TokenStore.shared.uploadIfNeeded()
    }

    // MARK: - Dispatch

    private func dispatch(_ e: Event) {
        if !e.id.isEmpty {
            guard !seenSet.contains(e.id) else { return }
            seenSet.insert(e.id)
            seenIDs.append(e.id)
            if seenIDs.count > Self.seenLimit {
                seenSet.remove(seenIDs.removeFirst())
            }
        }
        switch e {
        case .agentPresence(let p):
            agentOnline = p.online
        case .msgNew(let m):
            MessageStore.shared.apply(e)
            AppModel.shared.noticeApproval(in: m.text)
            if m.truncated == true, let api = PairingStore.shared.current?.api() {
                Task { await MessageStore.shared.fetchFullText(msgID: m.msgID, api: api) }
            }
        case .msgRead:
            MessageStore.shared.apply(e)
        case .callInvite, .callRinging, .callAccept, .callDecline, .callEnd, .callMissed:
            CallCoordinator.shared.handle(e)
        case .wsHello, .unknown:
            break
        }
        for c in subscribers.values { c.yield(e) }
    }

    private enum Keys {
        static let lastSeq = "last_seq"
    }
}
