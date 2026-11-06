import Foundation

// Swift mirror of protocol/relay.openapi.yaml. ProtocolTests round-trips every file in
// protocol/examples/events to keep it honest.

/// JSON coders for the wire format. Keys are mapped explicitly (no snake-case strategy) so
/// raw JSON kept in `UnknownEvent` survives untouched.
public enum ProtocolJSON {
    public static func decoder() -> JSONDecoder { JSONDecoder() }

    public static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return e
    }
}

// MARK: - String enums

/// A string enum that keeps values it does not know, so a newer relay never breaks decoding.
public protocol OpenStringEnum: RawRepresentable, Codable, Hashable, Sendable, CustomStringConvertible
where RawValue == String {
    init(rawValue: String)
}

extension OpenStringEnum {
    public var description: String { rawValue }
}

public struct Platform: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let ios = Self(rawValue: "ios")
}

/// A side of the conversation (`Party` in the OpenAPI).
public struct Party: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let agent = Self(rawValue: "agent")
    public static let user = Self(rawValue: "user")
}

/// Who performed an action (`Actor` in the OpenAPI).
public struct EventActor: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let agent = Self(rawValue: "agent")
    public static let user = Self(rawValue: "user")
    public static let relay = Self(rawValue: "relay")
}

public struct Priority: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let normal = Self(rawValue: "normal")
    public static let urgent = Self(rawValue: "urgent")
}

public struct CallDirection: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let agentToUser = Self(rawValue: "agent_to_user")
    public static let userToAgent = Self(rawValue: "user_to_agent")
}

public struct CallState: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let ringing = Self(rawValue: "ringing")
    public static let active = Self(rawValue: "active")
    public static let ended = Self(rawValue: "ended")
    public static let missed = Self(rawValue: "missed")
    public static let declined = Self(rawValue: "declined")
    public static let canceled = Self(rawValue: "canceled")

    public var isTerminal: Bool { self != .ringing && self != .active }
}

public struct EndReason: OpenStringEnum {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let hangup = Self(rawValue: "hangup")
    public static let canceled = Self(rawValue: "canceled")
    public static let roomClosed = Self(rawValue: "room_closed")
    public static let error = Self(rawValue: "error")
}

public enum APNsEnvironment: String, Codable, Sendable, Hashable {
    case sandbox
    case production
}

// MARK: - Raw JSON

/// Any JSON value. Integers stay `Int64` so ids and timestamps do not lose precision.
public enum JSONValue: Codable, Sendable, Hashable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
        } else if let b = try? c.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? c.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? c.decode(Double.self) {
            self = .double(d)
        } else if let s = try? c.decode(String.self) {
            self = .string(s)
        } else if let a = try? c.decode([JSONValue].self) {
            self = .array(a)
        } else {
            self = .object(try c.decode([String: JSONValue].self))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .int(let i): try c.encode(i)
        case .double(let d): try c.encode(d)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var int64Value: Int64? {
        switch self {
        case .int(let i): return i
        case .double(let d) where d.rounded() == d && abs(d) < 9.0e18: return Int64(d)
        default: return nil
        }
    }
}

// MARK: - Pairing

public struct PairRequest: Codable, Sendable, Hashable {
    public var pairingToken: String
    public var deviceName: String
    public var platform: Platform
    public var appVersion: String?
    /// Hex alert/background token from UNUserNotificationCenter registration.
    public var apnsToken: String?
    /// Hex PushKit VoIP token.
    public var voipToken: String?
    public var apnsEnv: APNsEnvironment?

    public init(
        pairingToken: String,
        deviceName: String,
        platform: Platform = .ios,
        appVersion: String? = nil,
        apnsToken: String? = nil,
        voipToken: String? = nil,
        apnsEnv: APNsEnvironment? = .production
    ) {
        self.pairingToken = pairingToken
        self.deviceName = deviceName
        self.platform = platform
        self.appVersion = appVersion
        self.apnsToken = apnsToken
        self.voipToken = voipToken
        self.apnsEnv = apnsEnv
    }

    enum CodingKeys: String, CodingKey {
        case pairingToken = "pairing_token"
        case deviceName = "device_name"
        case platform
        case appVersion = "app_version"
        case apnsToken = "apns_token"
        case voipToken = "voip_token"
        case apnsEnv = "apns_env"
    }
}

/// Body of `POST /v1/device/apns`.
public struct APNsTokens: Codable, Sendable, Hashable {
    public var apnsToken: String?
    public var voipToken: String?
    public var apnsEnv: APNsEnvironment

    public init(apnsToken: String? = nil, voipToken: String? = nil, apnsEnv: APNsEnvironment) {
        self.apnsToken = apnsToken
        self.voipToken = voipToken
        self.apnsEnv = apnsEnv
    }

    enum CodingKeys: String, CodingKey {
        case apnsToken = "apns_token"
        case voipToken = "voip_token"
        case apnsEnv = "apns_env"
    }
}

public struct PairResponse: Codable, Sendable, Hashable {
    public let deviceID: String
    public let deviceJWT: String
    /// base64url, 32 bytes: the HMAC key for push payloads.
    public let pushSecret: String
    public let relayID: String
    public let agentName: String

    public init(deviceID: String, deviceJWT: String, pushSecret: String, relayID: String, agentName: String) {
        self.deviceID = deviceID
        self.deviceJWT = deviceJWT
        self.pushSecret = pushSecret
        self.relayID = relayID
        self.agentName = agentName
    }

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case deviceJWT = "device_jwt"
        case pushSecret = "push_secret"
        case relayID = "relay_id"
        case agentName = "agent_name"
    }
}

public struct Device: Codable, Sendable, Hashable, Identifiable {
    public let deviceID: String
    public let name: String
    public let platform: Platform
    public let appVersion: String?
    public let createdAt: Int64
    public let lastSeenAt: Int64?
    public let revokedAt: Int64?
    public let hasPushToken: Bool

    public var id: String { deviceID }

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case name, platform
        case appVersion = "app_version"
        case createdAt = "created_at"
        case lastSeenAt = "last_seen_at"
        case revokedAt = "revoked_at"
        case hasPushToken = "has_push_token"
    }
}

// MARK: - Status

public struct Status: Codable, Sendable, Hashable {
    public let relayID: String
    public let version: String
    public let agentName: String
    public let agentOnline: Bool
    /// `apns` when the relay has APNs push configured, `none` otherwise.
    public let pushProvider: String
    /// Only returned to the agent.
    public let deviceCount: Int?
    /// The call currently ringing or active, if this phone may see it.
    public let activeCall: Call?

    enum CodingKeys: String, CodingKey {
        case relayID = "relay_id"
        case version
        case agentName = "agent_name"
        case agentOnline = "agent_online"
        case pushProvider = "push_provider"
        case deviceCount = "device_count"
        case activeCall = "active_call"
    }
}

// MARK: - Calls

public struct Call: Codable, Sendable, Hashable, Identifiable {
    public let callID: String
    public let direction: CallDirection
    public let state: CallState
    public let reason: String?
    public let priority: Priority
    public let agentName: String
    public let createdAt: Int64
    public let answeredAt: Int64?
    public let endedAt: Int64?
    public let endedBy: EventActor?
    public let endReason: EndReason?
    public let durationMs: Int64?
    /// Device that placed or answered the call.
    public let deviceID: String?
    /// Targeted call only: the phones it rings.
    public let deviceIDs: [String]?

    public init(
        callID: String, direction: CallDirection, state: CallState, reason: String? = nil,
        priority: Priority = .normal, agentName: String, createdAt: Int64,
        answeredAt: Int64? = nil, endedAt: Int64? = nil, endedBy: EventActor? = nil,
        endReason: EndReason? = nil, durationMs: Int64? = nil, deviceID: String? = nil,
        deviceIDs: [String]? = nil
    ) {
        self.callID = callID
        self.direction = direction
        self.state = state
        self.reason = reason
        self.priority = priority
        self.agentName = agentName
        self.createdAt = createdAt
        self.answeredAt = answeredAt
        self.endedAt = endedAt
        self.endedBy = endedBy
        self.endReason = endReason
        self.durationMs = durationMs
        self.deviceID = deviceID
        self.deviceIDs = deviceIDs
    }

    public var id: String { callID }
    public var isRinging: Bool { state == .ringing }
    public var isActive: Bool { state == .active }
    /// An agent call in progress: a phone that is not on it may join.
    public var isJoinable: Bool { isActive && direction == .agentToUser }

    enum CodingKeys: String, CodingKey {
        case callID = "call_id"
        case direction, state, reason, priority
        case agentName = "agent_name"
        case createdAt = "created_at"
        case answeredAt = "answered_at"
        case endedAt = "ended_at"
        case endedBy = "ended_by"
        case endReason = "end_reason"
        case durationMs = "duration_ms"
        case deviceID = "device_id"
        case deviceIDs = "device_ids"
    }
}

public struct JoinInfo: Codable, Sendable, Hashable {
    public let livekitURL: String
    /// Valid for this room only, for the 120 s join window.
    public let livekitToken: String
    public let room: String
    public let identity: String
    public let expiresAt: Int64

    enum CodingKeys: String, CodingKey {
        case livekitURL = "livekit_url"
        case livekitToken = "livekit_token"
        case room, identity
        case expiresAt = "expires_at"
    }
}

public struct CallWithJoin: Codable, Sendable, Hashable {
    public let call: Call
    public let join: JoinInfo
}

public struct CallList: Codable, Sendable, Hashable {
    public let calls: [Call]
}

// MARK: - Messages

public struct Message: Codable, Sendable, Hashable, Identifiable {
    public let msgID: String
    public let from: Party
    public let text: String
    public let replyTo: String?
    public let clientMsgID: String?
    /// Sending device when `from` is `user`.
    public let deviceID: String?
    public let createdAt: Int64
    public let readAt: Int64?

    public init(
        msgID: String, from: Party, text: String, replyTo: String? = nil, clientMsgID: String? = nil,
        deviceID: String? = nil, createdAt: Int64, readAt: Int64? = nil
    ) {
        self.msgID = msgID
        self.from = from
        self.text = text
        self.replyTo = replyTo
        self.clientMsgID = clientMsgID
        self.deviceID = deviceID
        self.createdAt = createdAt
        self.readAt = readAt
    }

    public var id: String { msgID }
    public var fromAgent: Bool { from == .agent }

    enum CodingKeys: String, CodingKey {
        case msgID = "msg_id"
        case from, text
        case replyTo = "reply_to"
        case clientMsgID = "client_msg_id"
        case deviceID = "device_id"
        case createdAt = "created_at"
        case readAt = "read_at"
    }
}

public struct MessagePage: Codable, Sendable, Hashable {
    public let messages: [Message]
    public let hasMore: Bool

    enum CodingKeys: String, CodingKey {
        case messages
        case hasMore = "has_more"
    }
}

// MARK: - Errors

/// The relay's error body: `{"error":{"code","message"}}`.
public struct ApiError: Codable, Sendable, Hashable {
    public struct Detail: Codable, Sendable, Hashable {
        public let code: String
        public let message: String
    }

    public let error: Detail
}

// MARK: - Events

public struct CallInvite: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let callID: String
    public let direction: CallDirection
    public let agentName: String
    /// Empty when the user called without a reason.
    public let reason: String
    public let priority: Priority
    /// Do not ring after this instant.
    public let expiresAt: Int64
    /// Targeted call only. The relay never sends other phones its events, so no filtering is needed.
    public let deviceIDs: [String]?

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case callID = "call_id"
        case direction
        case agentName = "agent_name"
        case reason, priority
        case expiresAt = "expires_at"
        case deviceIDs = "device_ids"
    }
}

public struct CallRinging: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let callID: String
    public let deviceID: String

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case callID = "call_id"
        case deviceID = "device_id"
    }
}

/// Shared shape of `call.accept` and `call.decline`.
public struct CallAnswer: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let callID: String
    public let by: Party
    public let deviceID: String?

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case callID = "call_id"
        case by
        case deviceID = "device_id"
    }
}

public struct CallEnd: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let callID: String
    public let by: EventActor
    public let reason: EndReason
    public let durationMs: Int64?

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case callID = "call_id"
        case by, reason
        case durationMs = "duration_ms"
    }
}

public struct CallMissed: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let callID: String

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case callID = "call_id"
    }
}

public struct MsgNew: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let msgID: String
    public let from: Party
    public let text: String
    public let replyTo: String?
    /// Only in push payloads: fetch the full text with `GET /v1/messages/{msg_id}`.
    public let truncated: Bool?

    public var message: Message {
        Message(msgID: msgID, from: from, text: text, replyTo: replyTo, createdAt: ts)
    }

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case msgID = "msg_id"
        case from, text
        case replyTo = "reply_to"
        case truncated
    }
}

public struct MsgRead: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let msgID: String
    public let by: Party

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case msgID = "msg_id"
        case by
    }
}

/// Ephemeral (no seq): the daemon connected or disconnected.
public struct AgentPresence: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let online: Bool
}

/// Ephemeral (no seq): first frame of every WebSocket.
public struct WSHello: Codable, Sendable, Hashable {
    public let id: String
    public let ts: Int64
    public let seq: Int64?
    public let relayID: String
    public let lastSeq: Int64
    public let serverTs: Int64

    enum CodingKeys: String, CodingKey {
        case id, ts, seq
        case relayID = "relay_id"
        case lastSeq = "last_seq"
        case serverTs = "server_ts"
    }
}

/// An event type this build does not know. The full JSON object is kept.
public struct UnknownEvent: Sendable, Hashable {
    public let type: String
    public let raw: [String: JSONValue]

    public var id: String { raw["id"]?.stringValue ?? "" }
    public var ts: Int64 { raw["ts"]?.int64Value ?? 0 }
    public var seq: Int64? { raw["seq"]?.int64Value }
}

/// A relay event: flat JSON object with a `type` discriminator.
public enum Event: Codable, Sendable, Hashable {
    case callInvite(CallInvite)
    case callRinging(CallRinging)
    case callAccept(CallAnswer)
    case callDecline(CallAnswer)
    case callEnd(CallEnd)
    case callMissed(CallMissed)
    case msgNew(MsgNew)
    case msgRead(MsgRead)
    case agentPresence(AgentPresence)
    case wsHello(WSHello)
    case unknown(UnknownEvent)

    public var type: String {
        switch self {
        case .callInvite: "call.invite"
        case .callRinging: "call.ringing"
        case .callAccept: "call.accept"
        case .callDecline: "call.decline"
        case .callEnd: "call.end"
        case .callMissed: "call.missed"
        case .msgNew: "msg.new"
        case .msgRead: "msg.read"
        case .agentPresence: "agent.presence"
        case .wsHello: "ws.hello"
        case .unknown(let e): e.type
        }
    }

    public var id: String {
        switch self {
        case .callInvite(let e): e.id
        case .callRinging(let e): e.id
        case .callAccept(let e), .callDecline(let e): e.id
        case .callEnd(let e): e.id
        case .callMissed(let e): e.id
        case .msgNew(let e): e.id
        case .msgRead(let e): e.id
        case .agentPresence(let e): e.id
        case .wsHello(let e): e.id
        case .unknown(let e): e.id
        }
    }

    public var ts: Int64 {
        switch self {
        case .callInvite(let e): e.ts
        case .callRinging(let e): e.ts
        case .callAccept(let e), .callDecline(let e): e.ts
        case .callEnd(let e): e.ts
        case .callMissed(let e): e.ts
        case .msgNew(let e): e.ts
        case .msgRead(let e): e.ts
        case .agentPresence(let e): e.ts
        case .wsHello(let e): e.ts
        case .unknown(let e): e.ts
        }
    }

    /// Position in the relay event log; nil for ephemeral events.
    public var seq: Int64? {
        switch self {
        case .callInvite(let e): e.seq
        case .callRinging(let e): e.seq
        case .callAccept(let e), .callDecline(let e): e.seq
        case .callEnd(let e): e.seq
        case .callMissed(let e): e.seq
        case .msgNew(let e): e.seq
        case .msgRead(let e): e.seq
        case .agentPresence(let e): e.seq
        case .wsHello(let e): e.seq
        case .unknown(let e): e.seq
        }
    }

    /// The call this event is about, for `call.*` events.
    public var callID: String? {
        switch self {
        case .callInvite(let e): e.callID
        case .callRinging(let e): e.callID
        case .callAccept(let e), .callDecline(let e): e.callID
        case .callEnd(let e): e.callID
        case .callMissed(let e): e.callID
        default: nil
        }
    }

    private struct TypeKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
        static let type = TypeKey(stringValue: "type")
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: TypeKey.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "call.invite": self = .callInvite(try CallInvite(from: decoder))
        case "call.ringing": self = .callRinging(try CallRinging(from: decoder))
        case "call.accept": self = .callAccept(try CallAnswer(from: decoder))
        case "call.decline": self = .callDecline(try CallAnswer(from: decoder))
        case "call.end": self = .callEnd(try CallEnd(from: decoder))
        case "call.missed": self = .callMissed(try CallMissed(from: decoder))
        case "msg.new": self = .msgNew(try MsgNew(from: decoder))
        case "msg.read": self = .msgRead(try MsgRead(from: decoder))
        case "agent.presence": self = .agentPresence(try AgentPresence(from: decoder))
        case "ws.hello": self = .wsHello(try WSHello(from: decoder))
        default:
            let raw = try decoder.singleValueContainer().decode([String: JSONValue].self)
            self = .unknown(UnknownEvent(type: type, raw: raw))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .callInvite(let e): try e.encode(to: encoder)
        case .callRinging(let e): try e.encode(to: encoder)
        case .callAccept(let e), .callDecline(let e): try e.encode(to: encoder)
        case .callEnd(let e): try e.encode(to: encoder)
        case .callMissed(let e): try e.encode(to: encoder)
        case .msgNew(let e): try e.encode(to: encoder)
        case .msgRead(let e): try e.encode(to: encoder)
        case .agentPresence(let e): try e.encode(to: encoder)
        case .wsHello(let e): try e.encode(to: encoder)
        case .unknown(let e):
            try e.raw.encode(to: encoder)
            return
        }
        var c = encoder.container(keyedBy: TypeKey.self)
        try c.encode(type, forKey: .type)
    }

    public static func parse(_ json: Data) throws -> Event {
        try ProtocolJSON.decoder().decode(Event.self, from: json)
    }

    public static func parse(_ json: String) throws -> Event {
        try parse(Data(json.utf8))
    }

    public func jsonData() throws -> Data {
        try ProtocolJSON.encoder().encode(self)
    }
}

/// `GET /v1/events` page.
public struct EventPage: Codable, Sendable, Hashable {
    public let events: [Event]
    /// Highest seq in the relay log, not just in this page.
    public let lastSeq: Int64
    public let hasMore: Bool
    /// Pass as `after_seq` for the next page; it can be past the last returned event.
    public let nextAfterSeq: Int64?

    enum CodingKeys: String, CodingKey {
        case events
        case lastSeq = "last_seq"
        case hasMore = "has_more"
        case nextAfterSeq = "next_after_seq"
    }
}
