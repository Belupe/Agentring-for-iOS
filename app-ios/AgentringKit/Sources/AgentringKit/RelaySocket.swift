import Foundation

public enum SocketEvent: Sendable, Hashable {
    /// The relay sent its first frame (`ws.hello`) on a new connection.
    case connected
    /// A connection that was up went down; the socket reconnects on its own.
    case disconnected
    case event(Event)
    /// Credentials rejected (close code 4401 or HTTP 401). The socket stops for good.
    case unauthorized
}

/// Reconnect delays: `initial * 2^attempt`, capped at `maximum`, times a random factor
/// in `1 ± jitter`.
public struct Backoff: Sendable, Hashable {
    public var initial: Duration
    public var maximum: Duration
    public var jitter: Double

    public init(initial: Duration = .seconds(1), maximum: Duration = .seconds(30), jitter: Double = 0.2) {
        self.initial = initial
        self.maximum = maximum
        self.jitter = jitter
    }

    public static let standard = Backoff()

    public func delay(attempt: Int) -> Duration {
        let base = min(maximum, initial * (1 << min(attempt, 10)))
        return base * Double.random(in: (1 - jitter)...(1 + jitter))
    }
}

/// Resumable event stream over `GET /v1/ws?after_seq=`. Reconnects with backoff and resumes
/// after the highest `seq` it has delivered. A stopped socket cannot be restarted.
public actor RelaySocket {
    public nonisolated let events: AsyncStream<SocketEvent>
    private let continuation: AsyncStream<SocketEvent>.Continuation

    private let baseURL: URL
    private let token: String
    private let session: URLSession
    private let userAgent: String
    private let pingInterval: Duration
    private let backoff: Backoff

    /// Highest `seq` delivered so far; the next connection asks for events after it.
    public private(set) var lastSeq: Int64
    private var loop: Task<Void, Never>?
    private var current: URLSessionWebSocketTask?
    private var awaitingPong = false
    private var stopped = false

    public init(
        baseURL: URL,
        token: String,
        afterSeq: Int64 = 0,
        session: URLSession = .shared,
        userAgent: String = "agentring-ios",
        pingInterval: Duration = .seconds(20),
        backoff: Backoff = .standard
    ) {
        (events, continuation) = AsyncStream.makeStream(of: SocketEvent.self, bufferingPolicy: .unbounded)
        self.baseURL = baseURL
        self.token = token
        self.session = session
        self.userAgent = userAgent
        self.pingInterval = pingInterval
        self.backoff = backoff
        self.lastSeq = afterSeq
    }

    public func start() {
        guard loop == nil, !stopped else { return }
        loop = Task { await self.run() }
    }

    /// Closes the connection and finishes `events`.
    public func stop() {
        guard !stopped else { return }
        stopped = true
        loop?.cancel()
        loop = nil
        current?.cancel(with: .normalClosure, reason: nil)
        current = nil
        continuation.finish()
    }

    private func run() async {
        var attempt = 0
        while !Task.isCancelled && !stopped {
            let request = RelayAPI.webSocketRequest(baseURL: baseURL, token: token, afterSeq: lastSeq, userAgent: userAgent)
            let task = session.webSocketTask(with: request)
            current = task
            awaitingPong = false
            task.resume()

            let pinger = Task { await self.pingLoop(task) }
            let wasConnected = await receiveLoop(task)
            pinger.cancel()
            let unauthorized = Self.isUnauthorized(task)
            task.cancel(with: .normalClosure, reason: nil)
            if current === task { current = nil }
            if stopped || Task.isCancelled { return }

            if wasConnected {
                attempt = 0
                continuation.yield(.disconnected)
            }
            if unauthorized {
                continuation.yield(.unauthorized)
                stop()
                return
            }
            do {
                try await Task.sleep(for: backoff.delay(attempt: attempt))
            } catch {
                return
            }
            attempt += 1
        }
    }

    /// Reads frames until the connection fails. Returns whether it ever got a frame.
    private func receiveLoop(_ task: URLSessionWebSocketTask) async -> Bool {
        var connected = false
        while true {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                return connected
            }
            if stopped { return connected }
            if !connected {
                connected = true
                continuation.yield(.connected)
            }
            let data: Data
            switch message {
            case .string(let s): data = Data(s.utf8)
            case .data(let d): data = d
            @unknown default: continue
            }
            // Frames that do not parse are dropped.
            guard let event = try? Event.parse(data) else { continue }
            if case .wsHello(let hello) = event, hello.lastSeq < lastSeq {
                // The relay's log is shorter than what we saw (relay reset): resume from its end.
                lastSeq = hello.lastSeq
            }
            if let seq = event.seq, seq > lastSeq { lastSeq = seq }
            continuation.yield(.event(event))
        }
    }

    private func pingLoop(_ task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            do {
                try await Task.sleep(for: pingInterval)
            } catch {
                return
            }
            guard current === task else { return }
            if awaitingPong {
                // No pong since the last ping: the connection is dead even if TCP has not noticed.
                task.cancel(with: .goingAway, reason: nil)
                return
            }
            awaitingPong = true
            task.sendPing { [weak self] error in
                Task { await self?.pongReceived(task, error: error) }
            }
        }
    }

    private func pongReceived(_ task: URLSessionWebSocketTask, error: (any Error)?) {
        guard current === task else { return }
        if error != nil {
            task.cancel(with: .goingAway, reason: nil)
        } else {
            awaitingPong = false
        }
    }

    private static func isUnauthorized(_ task: URLSessionWebSocketTask) -> Bool {
        if task.closeCode.rawValue == 4401 { return true }
        return (task.response as? HTTPURLResponse)?.statusCode == 401
    }
}
