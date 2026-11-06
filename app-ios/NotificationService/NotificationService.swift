import AgentringKit
import UserNotifications

/// Replaces the relay's fixed placeholder ("New message") with the real text, but only after the
/// HMAC verifies against the push secret in the shared Keychain. A push that fails verification
/// never shows its text: the body becomes a warning and the signed fields are dropped. Without a
/// pairing to check against (not paired, Keychain locked) there is nothing to warn about and only the
/// placeholder shows.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var original: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        original = request.content
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }

        guard let pairing = PairingStore.load() else {
            content.body = String(localized: "New message")
            deliver(content)
            return
        }
        guard let event = PushVerifier.verify(request.content.userInfo, pushSecret: pairing.pushSecret,
                                              relayID: pairing.relayID)
        else {
            deliver(Self.unverified(content))
            return
        }

        switch event {
        case .msgNew(let m):
            content.title = pairing.agentName
            content.body = m.truncated == true ? m.text + "…" : m.text
            content.threadIdentifier = "messages"
            content.categoryIdentifier = "MSG_REPLY"
            deliver(content)
        default:
            // Only msg.new is sent as an alert; anything else keeps the relay's placeholder.
            deliver(content)
        }
    }

    /// Out of time: the placeholder is safe to show as is.
    override func serviceExtensionTimeWillExpire() {
        if let original { deliver(original) }
    }

    private func deliver(_ content: UNNotificationContent) {
        contentHandler?(content)
        contentHandler = nil
    }

    private static func unverified(_ content: UNMutableNotificationContent) -> UNNotificationContent {
        content.title = "agentring"
        content.subtitle = ""
        content.body = String(localized: "Unverified notification ignored")
        content.userInfo = [SharedConfig.rejectedPushKey: true]
        content.categoryIdentifier = ""
        content.threadIdentifier = "unverified"
        return content
    }
}
