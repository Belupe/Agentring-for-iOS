import Foundation
import Observation
import UserNotifications

enum HomeDestination: Hashable {
    case messages
    case settings
}

/// Root state and routing: not paired (or onboarding unfinished) shows onboarding, paired shows Home.
@MainActor @Observable final class AppModel {
    static let shared = AppModel()

    enum Route: Equatable {
        case onboarding
        case main
    }

    var route: Route {
        PairingStore.shared.current != nil && onboardingDone ? .main : .onboarding
    }

    /// Navigation stack under Home, so a notification tap can open Messages.
    var path: [HomeDestination] = []
    /// Set while the thread is on screen: message banners are suppressed and messages marked read.
    var messagesVisible = false
    /// The relay stopped accepting this phone; the pairing screen explains why.
    var revokedNotice = false
    /// A repair waiting for this phone's signature. Presented over everything else.
    var approval: PendingApproval?

    /// Read on demand: a VoIP push can launch the app before first unlock, when defaults read as empty.
    private var onboardingDone: Bool {
        get {
            access(keyPath: \.onboardingDone)
            return UserDefaults.standard.bool(forKey: Self.onboardingKey)
        }
        set {
            withMutation(keyPath: \.onboardingDone) {
                UserDefaults.standard.set(newValue, forKey: Self.onboardingKey)
            }
        }
    }

    private static let onboardingKey = "onboarding_done"

    private init() {}

    /// Picks up what a launch before first unlock found locked. Runs on every unlock; each step only
    /// acts if its data was missing, so it is safe during a call.
    func protectedDataBecameAvailable() {
        PairingStore.shared.reloadIfNeeded()
        MessageStore.shared.reopenIfNeeded()
        EventSync.shared.reloadSeq()
        withMutation(keyPath: \.onboardingDone) {}
    }

    func finishOnboarding() {
        onboardingDone = true
        revokedNotice = false
        EventSync.shared.start()
    }

    func openMessages() {
        guard route == .main else { return }
        path = [.messages]
    }

    /// The message only holds an id: the details come from the vigía, at the address set by hand.
    func noticeApproval(in text: String) {
        guard let id = ApprovalClient.approvalID(in: text), approval?.id != id else { return }
        Task {
            if let pending = try? await ApprovalClient.fetch(id: id) { approval = pending }
        }
    }

    /// The relay answered 401: the device was revoked or the relay was reset.
    func handleRevoked() {
        guard PairingStore.shared.current != nil else { return }
        forgetPairing()
        revokedNotice = true
    }

    /// Forgets the pairing here and, best effort, revokes it on the relay. If the relay can't be
    /// reached the row stays, and a new pairing takes its push tokens.
    func unpair() {
        let api = PairingStore.shared.current?.api()
        forgetPairing()
        if let api { Task { try? await api.revokeThisDevice() } }
    }

    /// Keychain secrets, messages, seq and token state.
    private func forgetPairing() {
        EventSync.shared.reset()
        PairingStore.shared.clear()
        MessageStore.shared.clear()
        TokenStore.shared.resetUploaded()
        onboardingDone = false
        path = []
        messagesVisible = false
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }
}
