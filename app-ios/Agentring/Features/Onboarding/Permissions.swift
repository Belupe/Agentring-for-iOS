import AVFoundation
import Observation
import UIKit
import UserNotifications

/// Notification and microphone permission state, for onboarding and Settings.
@MainActor @Observable final class Permissions {
    enum Grant: Equatable {
        case unknown, notAsked, granted, denied

        var led: StatusLED.State {
            switch self {
            case .granted: .ok
            case .denied: .alert
            case .unknown, .notAsked: .off
            }
        }
    }

    private(set) var notifications: Grant = .unknown
    private(set) var microphone: Grant = .unknown

    func refresh() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notifications = switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: .granted
        case .denied: .denied
        case .notDetermined: .notAsked
        @unknown default: .unknown
        }
        microphone = switch AVAudioApplication.shared.recordPermission {
        case .granted: .granted
        case .denied: .denied
        case .undetermined: .notAsked
        @unknown default: .unknown
        }
    }

    func requestNotifications() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await refresh()
    }

    func requestMicrophone() async {
        _ = await AVAudioApplication.requestRecordPermission()
        await refresh()
    }

    static func openAppSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }

    static func openNotificationSettings() {
        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
    }
}
