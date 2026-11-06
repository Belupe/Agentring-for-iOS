import AgentringKit
import OSLog
import UIKit
import UserNotifications

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    private static let log = Logger(subsystem: "dev.agentring", category: "push")

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(NotificationCategories.all)
        // Alert and background pushes need the token even before the user allows banners.
        application.registerForRemoteNotifications()
        PushKitRegistry.shared.start()
        NotificationCenter.default.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated { AppModel.shared.protectedDataBecameAvailable() }
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        TokenStore.shared.apnsToken = deviceToken.hexString
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        Self.log.error("APNs registration failed: \(error.localizedDescription, privacy: .public)")
    }

    /// Background pushes (`call.end`, `call.missed`, `call.accept`). Only verified events are applied.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        guard let event = PushInbox.verify(PushVerifier.signedFields(userInfo)) else { return .noData }
        // Forwards call.* events to CallCoordinator.shared.handle and waits for any join notification.
        await EventSync.shared.ingestInBackground(event)
        return .newData
    }

    // MARK: - UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let content = notification.request.content
        let fields = PushVerifier.signedFields(content.userInfo)
        let category = content.categoryIdentifier
        let rejected = content.userInfo[SharedConfig.rejectedPushKey] != nil
        return await NotificationRouter.presentation(fields: fields, category: category, rejected: rejected)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let content = response.notification.request.content
        let tap = NotificationTap(
            action: response.actionIdentifier,
            category: content.categoryIdentifier,
            fields: PushVerifier.signedFields(content.userInfo),
            replyText: (response as? UNTextInputNotificationResponse)?.userText,
            callID: content.userInfo[NotificationCategories.callIDKey] as? String
        )
        await NotificationRouter.handle(tap)
    }
}

/// Verifies signed push fields against the stored pairing.
@MainActor enum PushInbox {
    static func verify(_ fields: [String: String]) -> Event? {
        PairingStore.shared.reloadIfNeeded()
        guard !fields.isEmpty, let p = PairingStore.shared.current else { return nil }
        return PushVerifier.verify(fields, pushSecret: p.pushSecret, relayID: p.relayID)
    }
}
