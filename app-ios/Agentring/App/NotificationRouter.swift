import AgentringKit
import OSLog
import UIKit
import UserNotifications

enum NotificationCategories {
    /// Message from the agent, with an inline reply. The relay sets it in the APNs payload.
    static let messageReply = "MSG_REPLY"
    /// Local notification: another phone is on a call this one can join.
    static let callJoin = "CALL_JOIN"
    static let replyAction = "REPLY"
    static let joinAction = "JOIN"
    /// userInfo key with the call id on a CALL_JOIN notification.
    static let callIDKey = "call_id"
    static let messagesThread = "messages"

    static var all: Set<UNNotificationCategory> {
        let reply = UNTextInputNotificationAction(
            identifier: replyAction,
            title: String(localized: "Reply"),
            // The reply reaches an agent that may act on infrastructure: not from a locked phone.
            options: [.authenticationRequired],
            textInputButtonTitle: String(localized: "Send"),
            textInputPlaceholder: String(localized: "Reply to the agent"))
        let join = UNNotificationAction(identifier: joinAction, title: String(localized: "Join"), options: [.foreground])
        return [
            UNNotificationCategory(identifier: messageReply, actions: [reply], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: callJoin, actions: [join], intentIdentifiers: [], options: []),
        ]
    }
}

/// What the delegate extracted from a notification response, so it can cross to the main actor.
struct NotificationTap: Sendable {
    let action: String
    let category: String
    let fields: [String: String]
    let replyText: String?
    let callID: String?
}

@MainActor enum NotificationRouter {
    private static let log = Logger(subsystem: "dev.agentring", category: "notifications")

    static func presentation(fields: [String: String], category: String, rejected: Bool) -> UNNotificationPresentationOptions {
        if rejected { return [] }
        if let event = PushInbox.verify(fields) {
            EventSync.shared.ingest(event)
            if case .msgNew = event, AppModel.shared.messagesVisible { return [] }
        } else if category == NotificationCategories.messageReply {
            // Only a placeholder that could not be checked: the socket brings the real message.
            return []
        }
        return [.banner, .list, .sound]
    }

    static func handle(_ tap: NotificationTap) async {
        switch (tap.category, tap.action) {
        case (NotificationCategories.messageReply, NotificationCategories.replyAction):
            await reply(text: tap.replyText ?? "", fields: tap.fields)
        case (NotificationCategories.messageReply, UNNotificationDefaultActionIdentifier):
            if let event = PushInbox.verify(tap.fields) { EventSync.shared.ingest(event) }
            AppModel.shared.openMessages()
        case (NotificationCategories.callJoin, NotificationCategories.joinAction),
             (NotificationCategories.callJoin, UNNotificationDefaultActionIdentifier):
            if let id = tap.callID { await CallCoordinator.shared.join(callID: id) }
        default:
            break
        }
    }

    /// Inline reply, after iOS asked to unlock the phone. Works when iOS launched the app in the
    /// background for it: the pairing comes from the Keychain and the outbox keeps the message if the
    /// request fails.
    private static func reply(text raw: String, fields: [String: String]) async {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        PairingStore.shared.reloadIfNeeded()
        guard !text.isEmpty, let pairing = PairingStore.shared.current else { return }

        let task = UIApplication.shared.beginBackgroundTask(withName: "reply")
        defer { UIApplication.shared.endBackgroundTask(task) }

        var replyTo: String?
        if let event = PushInbox.verify(fields), case .msgNew(let m) = event {
            EventSync.shared.ingest(event)
            replyTo = m.msgID
        }
        let api = pairing.api()
        do {
            try await MessageStore.shared.send(text: text, replyTo: replyTo, api: api)
            // Replying implies the user read what the agent said.
            if let replyTo { try? await MessageStore.shared.markRead(msgID: replyTo, api: api) }
            await MessageStore.shared.markAgentMessagesRead(api: api)
            await removeDeliveredMessages()
        } catch let e as RelayAPIError where e.isUnauthorized {
            AppModel.shared.handleRevoked()
        } catch {
            log.error("inline reply failed: \(error.localizedDescription, privacy: .public)")
            await postReplyFailed(text: text, reason: error.localizedDescription)
        }
    }

    private static func removeDeliveredMessages() async {
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications()
            .filter { $0.request.content.threadIdentifier == NotificationCategories.messagesThread }
            .map(\.request.identifier)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    /// The failed reply stays in the outbox; Messages offers Retry.
    private static func postReplyFailed(text: String, reason: String) async {
        let content = UNMutableNotificationContent()
        content.title = String(localized: "Reply not sent")
        content.subtitle = text
        content.body = reason
        content.threadIdentifier = NotificationCategories.messagesThread
        let request = UNNotificationRequest(identifier: "reply-failed-\(UUID().uuidString)", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }
}
