import Foundation
import Testing
@testable import AgentringKit

@Suite(.timeLimit(.minutes(1))) struct RelaySocketTests {
    static func hello(lastSeq: Int64) -> String {
        #"{"type":"ws.hello","id":"evt_h","ts":1,"relay_id":"rly_1","last_seq":\#(lastSeq),"server_ts":1}"#
    }

    static let missed48 = #"{"type":"call.missed","id":"evt_48","ts":2,"seq":48,"call_id":"call_1"}"#
    static let fast = Backoff(initial: .milliseconds(10), maximum: .milliseconds(50), jitter: 0.2)

    /// Collects stream items until `count` arrived or the stream finished.
    static func collect(_ socket: RelaySocket, count: Int) async -> [SocketEvent] {
        var out: [SocketEvent] = []
        for await e in socket.events {
            out.append(e)
            if out.count == count { break }
        }
        return out
    }

    static func label(_ e: SocketEvent) -> String {
        switch e {
        case .connected: "connected"
        case .disconnected: "disconnected"
        case .unauthorized: "unauthorized"
        case .event(let ev): ev.type + (ev.seq.map { "#\($0)" } ?? "")
        }
    }

    @Test func resumesAfterLastSeqAndStopsOn4401() async throws {
        let server = try TestWebSocketServer([
            .upgrade(frames: [Self.hello(lastSeq: 48), "garbage", Self.missed48], close: 1000),
            .upgrade(frames: [Self.hello(lastSeq: 48)], close: 4401),
        ])
        let base = try await server.start()
        defer { server.stop() }

        let socket = RelaySocket(baseURL: base, token: "jwt", afterSeq: 40, session: URLSession(configuration: .ephemeral), backoff: Self.fast)
        await socket.start()
        var labels: [String] = []
        for await e in socket.events { labels.append(Self.label(e)) }

        #expect(labels == [
            "connected", "ws.hello", "call.missed#48", "disconnected",
            "connected", "ws.hello", "disconnected", "unauthorized",
        ])
        #expect(await socket.lastSeq == 48)
        let ups = server.upgrades
        #expect(ups.count == 2)
        #expect(ups.map { $0.query["after_seq"] } == ["40", "48"])
        #expect(ups.allSatisfy { $0.headers["authorization"] == "Bearer jwt" && $0.target.hasPrefix("/v1/ws?") })
    }

    @Test func httpUnauthorizedStops() async throws {
        let server = try TestWebSocketServer([.rejectHTTP(401)])
        let base = try await server.start()
        defer { server.stop() }

        let socket = RelaySocket(baseURL: base, token: "bad", session: URLSession(configuration: .ephemeral), backoff: Self.fast)
        await socket.start()
        var labels: [String] = []
        for await e in socket.events { labels.append(Self.label(e)) }
        #expect(labels == ["unauthorized"])
        #expect(server.upgrades.count == 1)
    }

    @Test func retriesAfterServerErrors() async throws {
        let server = try TestWebSocketServer([.rejectHTTP(502), .rejectHTTP(502), .upgrade(frames: [Self.hello(lastSeq: 0)], close: nil)])
        let base = try await server.start()
        defer { server.stop() }

        let socket = RelaySocket(baseURL: base, token: "jwt", session: URLSession(configuration: .ephemeral), backoff: Self.fast)
        await socket.start()
        let got = await Self.collect(socket, count: 2).map(Self.label)
        #expect(got == ["connected", "ws.hello"])
        #expect(server.upgrades.count == 3)
        await socket.stop()
    }

    @Test func relayResetLowersLastSeq() async throws {
        let server = try TestWebSocketServer([.upgrade(frames: [Self.hello(lastSeq: 5)], close: nil)])
        let base = try await server.start()
        defer { server.stop() }

        let socket = RelaySocket(baseURL: base, token: "jwt", afterSeq: 100, session: URLSession(configuration: .ephemeral), backoff: Self.fast)
        await socket.start()
        _ = await Self.collect(socket, count: 2)
        #expect(await socket.lastSeq == 5)
        await socket.stop()
        var rest: [SocketEvent] = []
        for await e in socket.events { rest.append(e) }
        #expect(rest.isEmpty, "stop finishes the stream")
    }

    @Test func missingPongReconnects() async throws {
        // The test server never answers pings.
        let server = try TestWebSocketServer([
            .upgrade(frames: [Self.hello(lastSeq: 0)], close: nil),
            .upgrade(frames: [Self.hello(lastSeq: 0)], close: nil),
        ])
        let base = try await server.start()
        defer { server.stop() }

        let socket = RelaySocket(baseURL: base, token: "jwt", session: URLSession(configuration: .ephemeral),
                                 pingInterval: .milliseconds(100), backoff: Self.fast)
        await socket.start()
        let got = await Self.collect(socket, count: 5).map(Self.label)
        #expect(got == ["connected", "ws.hello", "disconnected", "connected", "ws.hello"])
        await socket.stop()
    }

    @Test func backoffIsCappedWithJitter() {
        let b = Backoff(initial: .seconds(1), maximum: .seconds(30), jitter: 0.2)
        for attempt in 0..<20 {
            let base = min(30.0, pow(2.0, Double(min(attempt, 10))))
            let d = b.delay(attempt: attempt)
            #expect(d >= .seconds(base * 0.8) && d <= .seconds(base * 1.2), "attempt \(attempt): \(d)")
        }
    }
}
