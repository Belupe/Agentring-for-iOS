import CryptoKit
import Foundation

/// What the vigía wants to do. `title` and `lines` are written by its code; `claudeSays` by the model.
struct ApprovalAction: Decodable, Sendable {
    let approvalID: String
    let incidentID: String
    let service: String
    let tier: String
    let verb: String
    let args: [String: String]
    let title: String
    let lines: [String]
    let hazards: [String]
    let claudeSays: String
    let expiresAt: Double

    enum CodingKeys: String, CodingKey {
        case approvalID = "approval_id"
        case incidentID = "incident_id"
        case service, tier, verb, args, title, lines, hazards
        case claudeSays = "claude_says"
        case expiresAt = "expires_at"
    }

    var needsValue: Bool { args["value_source"] == "user" }
}

struct PendingApproval: Identifiable, Sendable {
    /// Exactly as the server sent it: the signature covers these bytes.
    let actionJSON: String
    let action: ApprovalAction
    var id: String { action.approvalID }
}

enum ApprovalClient {
    enum Failure: LocalizedError {
        case notConfigured
        case server(Int)

        var errorDescription: String? {
            switch self {
            case .notConfigured: String(localized: "Add the vigía's address in Settings first.")
            case .server(let status): String(localized: "The vigía answered \(status).")
            }
        }
    }

    private static let baseKey = "vigia_base_url"

    /// Fixed here, by hand, and never taken from a message: only the id is. A link from elsewhere
    /// could otherwise show one action and get a signature for another.
    static var baseURL: String {
        get { SharedConfig.defaults.string(forKey: baseKey) ?? "" }
        set { SharedConfig.defaults.set(newValue, forKey: baseKey) }
    }

    static func approvalID(in text: String) -> String? {
        (try? /\/aprobar\/([0-9a-f]{32})/.firstMatch(in: text)).map { String($0.1) }
    }

    private static func url(_ path: String) throws -> URL {
        guard baseURL.hasPrefix("https://"), let url = URL(string: baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + path) else {
            throw Failure.notConfigured
        }
        return url
    }

    /// Nil when it is no longer waiting for an answer.
    static func fetch(id: String) async throws -> PendingApproval? {
        struct Body: Decodable {
            let action_json: String
            let state: String
        }
        let (data, response) = try await URLSession.shared.data(from: url("/v1/approvals/\(id)"))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 404 { return nil }
        guard status == 200 else { throw Failure.server(status) }
        let body = try JSONDecoder().decode(Body.self, from: data)
        guard body.state == "pending" else { return nil }
        return PendingApproval(actionJSON: body.action_json, action: try JSONDecoder().decode(ApprovalAction.self, from: Data(body.action_json.utf8)))
    }

    private static func hex(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Must match signedMessage in vigia/src/repair/approvals.ts and signed_message in vigia-repair.
    static func message(decision: String, actionJSON: String, value: String?) -> Data {
        Data("vigia-approval-v1\n\(decision)\n\(hex(actionJSON))\n\(value.map(hex) ?? "")".utf8)
    }

    /// Asks for Face ID, then sends the signed decision. The bearer key isn't needed, or known here.
    static func decide(_ approval: PendingApproval, approve: Bool, value: String?) async throws {
        guard let deviceID = ApprovalKey.deviceID else { throw ApprovalKey.Failure.missing }
        let decision = approve ? "approve" : "reject"
        let sendValue = approve ? value : nil
        let toSign = message(decision: decision, actionJSON: approval.actionJSON, value: sendValue)
        let signature = try await Task.detached(priority: .userInitiated) { try ApprovalKey.sign(toSign) }.value

        var signed: [String: String] = [
            "approval_id": approval.id,
            "decision": decision,
            "device_id": deviceID,
            "signature": signature.base64EncodedString(),
        ]
        if let sendValue { signed["value"] = sendValue }
        var request = URLRequest(url: try url("/v1/incidents/\(approval.action.incidentID)/answer"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["approval": signed])
        let (_, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw Failure.server(status) }
    }
}
