import CryptoKit
import Foundation
import Network

/// Minimal WebSocket server on 127.0.0.1 for RelaySocket tests: speaks the HTTP upgrade
/// itself so tests can check the request line and headers. It never answers pings.
final class TestWebSocketServer: @unchecked Sendable {
    enum Script: Sendable {
        case rejectHTTP(Int)
        /// Upgrade, send these text frames, then send a close frame with this code (nil keeps it open).
        case upgrade(frames: [String], close: UInt16?)
    }

    struct Upgrade: Sendable {
        let target: String
        let headers: [String: String]
        var query: [String: String] {
            let items = URLComponents(string: target)?.queryItems ?? []
            return Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { _, b in b })
        }
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "test-ws-server")
    private let lock = NSLock()
    private var scripts: [Script]
    private var received: [Upgrade] = []
    private var connections: [NWConnection] = []

    init(_ scripts: [Script]) throws {
        self.scripts = scripts
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
        listener.newConnectionHandler = { [weak self] c in self?.accept(c) }
    }

    /// Starts listening and returns the base URL (`http://127.0.0.1:<port>`).
    func start() async throws -> URL {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<URL, any Error>) in
            let resumed = OnceFlag()
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready:
                    if resumed.claim() { cont.resume(returning: URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!) }
                case .failed(let e):
                    if resumed.claim() { cont.resume(throwing: e) }
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    func stop() {
        listener.cancel()
        lock.withLock { connections.forEach { $0.cancel() } }
    }

    var upgrades: [Upgrade] { lock.withLock { received } }

    private func accept(_ c: NWConnection) {
        lock.withLock { connections.append(c) }
        c.start(queue: queue)
        readRequest(c, buffer: Data())
    }

    private func readRequest(_ c: NWConnection, buffer: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, error in
            guard let self, error == nil else { return }
            var buf = buffer
            if let data { buf.append(data) }
            if let end = buf.range(of: Data("\r\n\r\n".utf8)) {
                self.respond(c, head: String(decoding: buf[..<end.lowerBound], as: UTF8.self))
            } else if !done {
                self.readRequest(c, buffer: buf)
            }
        }
    }

    private func respond(_ c: NWConnection, head: String) {
        let lines = head.components(separatedBy: "\r\n")
        let target = lines.first?.split(separator: " ").dropFirst().first.map(String.init) ?? ""
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let script: Script = lock.withLock {
            received.append(Upgrade(target: target, headers: headers))
            return scripts.isEmpty ? .rejectHTTP(503) : scripts.removeFirst()
        }
        switch script {
        case .rejectHTTP(let status):
            send(c, Data("HTTP/1.1 \(status) Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)) { c.cancel() }
        case .upgrade(let frames, let close):
            let key = headers["sec-websocket-key"] ?? ""
            let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
            var out = Data("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n".utf8)
            for f in frames { out.append(Self.frame(opcode: 0x1, payload: Data(f.utf8))) }
            if let close {
                out.append(Self.frame(opcode: 0x8, payload: Data([UInt8(close >> 8), UInt8(close & 0xff)])))
            }
            send(c, out) {
                if close != nil {
                    self.queue.asyncAfter(deadline: .now() + 0.2) { c.cancel() }
                }
            }
            drain(c)
        }
    }

    private func drain(_ c: NWConnection) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] _, _, done, error in
            if error == nil && !done { self?.drain(c) }
        }
    }

    private func send(_ c: NWConnection, _ data: Data, then: @escaping @Sendable () -> Void) {
        c.send(content: data, completion: .contentProcessed { _ in then() })
    }

    private static func frame(opcode: UInt8, payload: Data) -> Data {
        var f = Data([0x80 | opcode])
        if payload.count < 126 {
            f.append(UInt8(payload.count))
        } else {
            f.append(126)
            f.append(UInt8(payload.count >> 8))
            f.append(UInt8(payload.count & 0xff))
        }
        f.append(payload)
        return f
    }
}

/// One-shot flag for resuming a continuation from a callback that can fire more than once.
final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false
    func claim() -> Bool {
        lock.withLock {
            defer { claimed = true }
            return !claimed
        }
    }
}
