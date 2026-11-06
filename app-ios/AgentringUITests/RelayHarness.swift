import Foundation
import XCTest

/// Talks to a local relay as the agent: pairing tokens, messages, and the agent WebSocket that
/// makes the relay report the agent as online.
///
/// Configured through the test runner environment (xcodebuild strips the `TEST_RUNNER_` prefix):
/// `TEST_RUNNER_AGENTRING_RELAY_URL` and `TEST_RUNNER_AGENTRING_API_KEY`.
final class RelayHarness: @unchecked Sendable {
    let baseURL: URL
    let apiKey: String
    private var agentSocket: URLSessionWebSocketTask?
    private let session = URLSession(configuration: .ephemeral)

    init() throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["AGENTRING_RELAY_URL"].flatMap(URL.init(string:)),
              let key = env["AGENTRING_API_KEY"], !key.isEmpty
        else {
            throw XCTSkip("Set TEST_RUNNER_AGENTRING_RELAY_URL and TEST_RUNNER_AGENTRING_API_KEY to run against a relay")
        }
        baseURL = url
        apiKey = key
    }

    // MARK: - REST as the agent

    /// A fresh `qr_payload`, the same JSON `agentring pair` puts in the QR code.
    func pairingPayload() async throws -> String {
        let body = try await request("POST", "/v1/pairing-tokens", json: [:])
        guard let payload = body["qr_payload"] as? String else { throw HarnessError("no qr_payload in \(body)") }
        return payload
    }

    @discardableResult
    func sendAgentMessage(_ text: String) async throws -> String {
        let body = try await request("POST", "/v1/messages", json: ["text": text])
        return body["msg_id"] as? String ?? ""
    }

    /// Texts of the messages the phone sent, oldest first.
    func userMessageTexts() async throws -> [String] {
        let body = try await request("GET", "/v1/messages?from=user&limit=500", json: nil)
        let list = body["messages"] as? [[String: Any]] ?? []
        return list.compactMap { $0["text"] as? String }
    }

    /// Polls until the phone's message reaches the relay, or the timeout passes.
    func waitForUserMessage(_ text: String, timeout: TimeInterval = 15) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if try await userMessageTexts().contains(text) { return true }
            try await Task.sleep(for: .milliseconds(500))
        }
        return false
    }

    func agentOnline() async throws -> Bool {
        let body = try await request("GET", "/v1/status", json: nil)
        return body["agent_online"] as? Bool ?? false
    }

    // MARK: - Agent presence

    /// Opens the agent WebSocket, as the daemon does, and waits until the relay counts it.
    func connectAgent() async throws {
        disconnectAgent()
        var components = URLComponents(url: baseURL.appending(path: "/v1/ws"), resolvingAgainstBaseURL: false)!
        components.scheme = baseURL.scheme == "https" ? "wss" : "ws"
        var req = URLRequest(url: components.url!)
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        let task = session.webSocketTask(with: req)
        agentSocket = task
        task.resume()
        receiveLoop(task)
        try await waitForPresence(true)
    }

    func disconnectAgent() {
        agentSocket?.cancel(with: .normalClosure, reason: nil)
        agentSocket = nil
    }

    func waitForPresence(_ online: Bool, timeout: TimeInterval = 10) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if try await agentOnline() == online { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        throw HarnessError("relay did not report agent_online=\(online)")
    }

    /// Keeps reading so the socket answers the relay's pings.
    private func receiveLoop(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self, weak task] result in
            guard case .success = result, let task else { return }
            self?.receiveLoop(task)
        }
    }

    // MARK: - HTTP

    private func request(_ method: String, _ path: String, json: [String: Any]?) async throws -> [String: Any] {
        var req = URLRequest(url: URL(string: path, relativeTo: baseURL)!)
        req.httpMethod = method
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        if let json {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: json)
        }
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw HarnessError("\(method) \(path) -> \(status): \(String(decoding: data, as: UTF8.self))")
        }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }
}

struct HarnessError: Error, CustomStringConvertible {
    let description: String
    init(_ d: String) { description = d }
}
