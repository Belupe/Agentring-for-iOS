import AgentringKit
import Foundation
import Observation
import OSLog
import SwiftData

/// One line of the conversation. Rows sent from this phone exist before the relay knows them:
/// their `msgID` is `local:<client_msg_id>` until `POST /v1/messages` answers.
@Model final class StoredMessage {
    @Attribute(.unique) var msgID: String
    var fromRaw: String
    var text: String
    var replyTo: String?
    var clientMsgID: String?
    /// Milliseconds since 1970, from the relay (or the phone's clock for unsent rows).
    var createdAt: Int64
    var readAt: Int64?
    /// Only the push preview is stored; the full text still has to be fetched.
    var truncated: Bool
    var sendStateRaw: String
    var sendError: String?

    init(msgID: String, from: Party, text: String, replyTo: String?, clientMsgID: String?,
         createdAt: Int64, readAt: Int64?, truncated: Bool, sendState: SendState) {
        self.msgID = msgID
        self.fromRaw = from.rawValue
        self.text = text
        self.replyTo = replyTo
        self.clientMsgID = clientMsgID
        self.createdAt = createdAt
        self.readAt = readAt
        self.truncated = truncated
        self.sendStateRaw = sendState.rawValue
    }

    enum SendState: String, Sendable {
        case sent, sending, failed
    }

    var fromAgent: Bool { fromRaw == Party.agent.rawValue }
    var sendState: SendState { SendState(rawValue: sendStateRaw) ?? .sent }
    var isLocal: Bool { msgID.hasPrefix("local:") }
    var date: Date { Date(timeIntervalSince1970: TimeInterval(createdAt) / 1000) }
}

/// The conversation with the agent. The relay is the source of truth; SwiftData keeps a local copy
/// so the thread shows at once, plus the outbox of messages that have not reached the relay yet.
@MainActor @Observable final class MessageStore {
    static let shared = MessageStore()

    private(set) var container: ModelContainer
    /// Running on the in-memory fallback.
    private var isTemporary = false
    private var context: ModelContext { container.mainContext }
    private static let log = Logger(subsystem: "dev.agentring", category: "messages")
    private static let maxStored = 1000

    /// Unread messages from the agent, kept current for the Home badge.
    private(set) var unreadCount = 0

    private init() {
        do {
            container = try ModelContainer(for: StoredMessage.self)
        } catch {
            // A store that cannot open is a cache: start empty. Before first unlock its file is
            // locked, so `reopenIfNeeded` tries again; a schema change in development just stays here.
            Self.log.error("message store reset: \(error.localizedDescription, privacy: .public)")
            container = try! ModelContainer(for: StoredMessage.self,
                                            configurations: ModelConfiguration(isStoredInMemoryOnly: true))
            isTemporary = true
        }
        recount()
    }

    /// Back to the store on disk. What the fallback held came from the relay, which has it all.
    func reopenIfNeeded() {
        guard isTemporary, let stored = try? ModelContainer(for: StoredMessage.self) else { return }
        container = stored
        isTemporary = false
        recount()
    }

    // MARK: - Applying relay data

    /// Inserts or updates by msg_id. A truncated push never overwrites a full text already stored.
    func upsert(_ m: Message, truncated: Bool = false) {
        if let existing = find(m.msgID) {
            if !truncated || existing.truncated {
                existing.text = m.text
                existing.truncated = truncated
            }
            existing.readAt = existing.readAt ?? m.readAt
            existing.replyTo = existing.replyTo ?? m.replyTo
            existing.sendStateRaw = StoredMessage.SendState.sent.rawValue
            existing.sendError = nil
        } else {
            // The relay echoes our own message; drop the outbox row that produced it.
            if let cid = m.clientMsgID, let local = find("local:\(cid)") { context.delete(local) }
            context.insert(StoredMessage(msgID: m.msgID, from: m.from, text: m.text, replyTo: m.replyTo,
                                         clientMsgID: m.clientMsgID, createdAt: m.createdAt, readAt: m.readAt,
                                         truncated: truncated, sendState: .sent))
        }
        save()
    }

    func apply(_ event: Event) {
        switch event {
        case .msgNew(let e):
            upsert(e.message, truncated: e.truncated == true)
        case .msgRead(let e):
            if let m = find(e.msgID), m.readAt == nil {
                m.readAt = e.ts
                save()
            }
        default:
            break
        }
    }

    /// Pulls every message newer than the newest one stored.
    func refresh(api: RelayAPI) async throws {
        var after = newestServerID()
        while true {
            let page = try await api.listMessages(after: after)
            for m in page.messages { upsert(m) }
            guard page.hasMore, let last = page.messages.last else { break }
            after = last.msgID
        }
        trim()
    }

    /// Replaces a truncated push preview with the full text.
    func fetchFullText(msgID: String, api: RelayAPI) async {
        guard let m = find(msgID), m.truncated else { return }
        do {
            upsert(try await api.message(id: msgID))
        } catch {
            Self.log.error("fetch \(msgID, privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    // MARK: - Read state

    /// Sends read receipts for the agent's unread messages, oldest first. Stops at the first failure.
    func markAgentMessagesRead(api: RelayAPI) async {
        let agent = Party.agent.rawValue
        let unread = (try? context.fetch(FetchDescriptor<StoredMessage>(
            predicate: #Predicate { $0.fromRaw == agent && $0.readAt == nil },
            sortBy: [SortDescriptor(\.createdAt)]))) ?? []
        for m in unread where !m.isLocal {
            do {
                try await api.markRead(messageID: m.msgID)
                m.readAt = Self.now()
                save()
            } catch {
                Self.log.error("markRead failed: \(error.localizedDescription, privacy: .public)")
                return
            }
        }
    }

    /// One message, for the inline reply from a notification.
    func markRead(msgID: String, api: RelayAPI) async throws {
        try await api.markRead(messageID: msgID)
        if let m = find(msgID), m.readAt == nil {
            m.readAt = Self.now()
            save()
        }
    }

    // MARK: - Outbox

    /// Queues a message and tries to send it. Returns the stored server message, or throws after
    /// leaving the row in the outbox as failed.
    @discardableResult
    func send(text: String, replyTo: String? = nil, api: RelayAPI) async throws -> Message {
        let cid = UUID().uuidString.lowercased()
        let row = StoredMessage(msgID: "local:\(cid)", from: .user, text: text, replyTo: replyTo, clientMsgID: cid,
                                createdAt: Self.now(), readAt: nil, truncated: false, sendState: .sending)
        context.insert(row)
        save()
        return try await deliver(clientMsgID: cid, api: api)
    }

    /// Sends a failed or stuck outbox row again with the same client_msg_id, so the relay never
    /// stores it twice.
    func retry(clientMsgID: String, api: RelayAPI) async {
        _ = try? await deliver(clientMsgID: clientMsgID, api: api)
    }

    /// Retries every row still in the outbox, after a reconnect.
    func flushOutbox(api: RelayAPI) async {
        let pending = (try? context.fetch(FetchDescriptor<StoredMessage>(
            predicate: #Predicate { $0.msgID.starts(with: "local:") },
            sortBy: [SortDescriptor(\.createdAt)]))) ?? []
        for row in pending {
            guard let cid = row.clientMsgID else { continue }
            await retry(clientMsgID: cid, api: api)
        }
    }

    private func deliver(clientMsgID cid: String, api: RelayAPI) async throws -> Message {
        guard let row = find("local:\(cid)") else { throw RelayAPIError.invalidResponse }
        row.sendStateRaw = StoredMessage.SendState.sending.rawValue
        row.sendError = nil
        save()
        do {
            let sent = try await api.postMessage(text: row.text, replyTo: row.replyTo, clientMsgID: cid)
            if let local = find("local:\(cid)") { context.delete(local) }
            upsert(sent)
            return sent
        } catch {
            if let local = find("local:\(cid)") {
                local.sendStateRaw = StoredMessage.SendState.failed.rawValue
                local.sendError = ErrorText.describe(error)
                save()
            }
            throw error
        }
    }

    // MARK: - Housekeeping

    func clear() {
        try? context.delete(model: StoredMessage.self)
        save()
    }

    private func find(_ msgID: String) -> StoredMessage? {
        var d = FetchDescriptor<StoredMessage>(predicate: #Predicate { $0.msgID == msgID })
        d.fetchLimit = 1
        return try? context.fetch(d).first
    }

    private func newestServerID() -> String? {
        var d = FetchDescriptor<StoredMessage>(
            predicate: #Predicate { !$0.msgID.starts(with: "local:") },
            sortBy: [SortDescriptor(\.msgID, order: .reverse)])
        d.fetchLimit = 1
        return try? context.fetch(d).first?.msgID
    }

    /// Keeps the newest `maxStored` messages.
    private func trim() {
        let total = (try? context.fetchCount(FetchDescriptor<StoredMessage>())) ?? 0
        guard total > Self.maxStored else { return }
        var d = FetchDescriptor<StoredMessage>(sortBy: [SortDescriptor(\.createdAt)])
        d.fetchLimit = total - Self.maxStored
        for m in (try? context.fetch(d)) ?? [] where !m.isLocal { context.delete(m) }
        save()
    }

    private func save() {
        do {
            try context.save()
        } catch {
            Self.log.error("save failed: \(error.localizedDescription, privacy: .public)")
        }
        recount()
    }

    private func recount() {
        let agent = Party.agent.rawValue
        unreadCount = (try? context.fetchCount(FetchDescriptor<StoredMessage>(
            predicate: #Predicate { $0.fromRaw == agent && $0.readAt == nil }))) ?? 0
    }

    private static func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
}
