import Foundation

public enum RelayAPIError: Error, Sendable, Hashable, LocalizedError {
    /// The relay answered with a non-2xx status. `code` is the `ApiError` code, or
    /// `http_<status>` when the body was not an error object.
    case http(status: Int, code: String, message: String)
    /// A device endpoint was called without a device JWT.
    case notPaired
    case invalidResponse

    public var status: Int? {
        if case .http(let status, _, _) = self { return status }
        return nil
    }

    public var code: String? {
        if case .http(_, let code, _) = self { return code }
        return nil
    }

    /// The credentials are no longer valid (device revoked or relay reset): the app must re-pair.
    public var isUnauthorized: Bool { status == 401 }

    public var errorDescription: String? {
        switch self {
        case .http(_, _, let message): message
        case .notPaired: "This phone is not paired"
        case .invalidResponse: "Invalid response from the relay"
        }
    }
}

/// REST client for the relay, as a device.
public actor RelayAPI {
    public nonisolated let baseURL: URL
    private let token: String?
    private let session: URLSession
    private let userAgent: String
    private let timeout: TimeInterval

    public init(
        baseURL: URL,
        token: String?,
        session: URLSession = .shared,
        userAgent: String = "agentring-ios",
        timeout: TimeInterval = 20
    ) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
        self.userAgent = userAgent
        self.timeout = timeout
    }

    // MARK: - Pairing and device

    public func pair(_ request: PairRequest) async throws -> PairResponse {
        try await send("POST", "/v1/pair", body: request, auth: false)
    }

    /// `POST /v1/device/apns`. Omitted tokens keep their stored value.
    public func updateAPNsTokens(_ tokens: APNsTokens) async throws {
        try await sendVoid("POST", "/v1/device/apns", body: tokens)
    }

    /// `DELETE /v1/device`: revokes this phone on the relay, so unpairing leaves no row behind.
    public func revokeThisDevice() async throws {
        try await sendVoid("DELETE", "/v1/device")
    }

    public func status() async throws -> Status {
        try await send("GET", "/v1/status")
    }

    // MARK: - Messages

    public func listMessages(after: String? = nil, since: Int64? = nil, from: Party? = nil, limit: Int = 200) async throws -> MessagePage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        if let since { query.append(URLQueryItem(name: "since", value: String(since))) }
        if let from { query.append(URLQueryItem(name: "from", value: from.rawValue)) }
        return try await send("GET", "/v1/messages", query: query)
    }

    public func message(id: String) async throws -> Message {
        try await send("GET", "/v1/messages/\(segment(id))")
    }

    /// A repeated `clientMsgID` returns the message already stored instead of a duplicate.
    public func postMessage(text: String, replyTo: String? = nil, clientMsgID: String? = nil) async throws -> Message {
        try await send("POST", "/v1/messages", body: PostMessageBody(text: text, replyTo: replyTo, clientMsgID: clientMsgID))
    }

    public func markRead(messageID: String) async throws {
        try await sendVoid("POST", "/v1/messages/\(segment(messageID))/read")
    }

    // MARK: - Calls

    /// Calls the agent (`user_to_agent`). The join info comes back at once; the call rings
    /// until the agent accepts. Fails with 503 `agent_offline` / `calls_unavailable` or 409 `busy`.
    public func createCall(reason: String? = nil) async throws -> CallWithJoin {
        try await send("POST", "/v1/calls", body: CreateCallBody(reason: reason))
    }

    public func listCalls(before: String? = nil, limit: Int? = nil) async throws -> CallList {
        var query: [URLQueryItem] = []
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        return try await send("GET", "/v1/calls", query: query)
    }

    public func call(id: String) async throws -> Call {
        try await send("GET", "/v1/calls/\(segment(id))")
    }

    /// Tells the relay this phone is showing the incoming call (measures ring latency).
    public func reportRinging(callID: String) async throws {
        try await sendVoid("POST", "/v1/calls/\(segment(callID))/ringing")
    }

    /// Answers a ringing call; after the ring window it fails with 409 `invalid_state` (use `joinCall`).
    public func acceptCall(id: String) async throws -> CallWithJoin {
        try await send("POST", "/v1/calls/\(segment(id))/accept")
    }

    /// Joins an agent call that is ringing or active, also after this phone declined or hung up.
    /// 409 `call_ended` once the call is over.
    public func joinCall(id: String) async throws -> CallWithJoin {
        try await send("POST", "/v1/calls/\(segment(id))/join")
    }

    public func declineCall(id: String) async throws -> Call {
        try await send("POST", "/v1/calls/\(segment(id))/decline")
    }

    public func endCall(id: String) async throws -> Call {
        try await send("POST", "/v1/calls/\(segment(id))/end")
    }

    // MARK: - Events

    public func events(afterSeq: Int64, limit: Int? = nil) async throws -> EventPage {
        var query = [URLQueryItem(name: "after_seq", value: String(afterSeq))]
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await send("GET", "/v1/events", query: query)
    }

    /// The upgrade request for `GET /v1/ws`, with the scheme mapped to ws/wss.
    public nonisolated func webSocketRequest(afterSeq: Int64) throws -> URLRequest {
        guard let token else { throw RelayAPIError.notPaired }
        return Self.webSocketRequest(baseURL: baseURL, token: token, afterSeq: afterSeq, userAgent: userAgent)
    }

    static func webSocketRequest(baseURL: URL, token: String, afterSeq: Int64, userAgent: String) -> URLRequest {
        var c = URLComponents(url: endpoint(baseURL, "/v1/ws"), resolvingAgainstBaseURL: false)!
        c.scheme = c.scheme?.lowercased() == "http" ? "ws" : (c.scheme?.lowercased() == "https" ? "wss" : c.scheme)
        c.queryItems = [URLQueryItem(name: "after_seq", value: String(afterSeq))]
        var r = URLRequest(url: c.url!)
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        return r
    }

    // MARK: - Plumbing

    private struct PostMessageBody: Encodable {
        let text: String
        let replyTo: String?
        let clientMsgID: String?
        enum CodingKeys: String, CodingKey {
            case text
            case replyTo = "reply_to"
            case clientMsgID = "client_msg_id"
        }
    }

    private struct CreateCallBody: Encodable {
        let reason: String?
    }

    static func endpoint(_ baseURL: URL, _ path: String) -> URL {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: base + path)!
    }

    private nonisolated func segment(_ id: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove("/")
        return id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
    }

    private func request(_ method: String, _ path: String, query: [URLQueryItem], body: Data?, auth: Bool) throws -> URLRequest {
        var url = Self.endpoint(baseURL, path)
        if !query.isEmpty {
            var c = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            c.queryItems = query
            url = c.url!
        }
        var r = URLRequest(url: url, timeoutInterval: timeout)
        r.httpMethod = method
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if auth {
            guard let token else { throw RelayAPIError.notPaired }
            r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return r
    }

    private func perform(_ method: String, _ path: String, query: [URLQueryItem], body: (any Encodable)?, auth: Bool) async throws -> Data {
        let encoded = try body.map { try ProtocolJSON.encoder().encode($0) }
        let req = try request(method, path, query: query, body: encoded, auth: auth)
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw RelayAPIError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let err = try? ProtocolJSON.decoder().decode(ApiError.self, from: data)
            throw RelayAPIError.http(
                status: http.statusCode,
                code: err?.error.code ?? "http_\(http.statusCode)",
                message: err?.error.message ?? "HTTP \(http.statusCode)"
            )
        }
        return data
    }

    private func send<T: Decodable>(
        _ method: String, _ path: String, query: [URLQueryItem] = [], body: (any Encodable)? = nil, auth: Bool = true
    ) async throws -> T {
        let data = try await perform(method, path, query: query, body: body, auth: auth)
        return try ProtocolJSON.decoder().decode(T.self, from: data)
    }

    private func sendVoid(_ method: String, _ path: String, body: (any Encodable)? = nil) async throws {
        _ = try await perform(method, path, query: [], body: body, auth: true)
    }
}
