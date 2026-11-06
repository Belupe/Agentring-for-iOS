import SwiftUI

@main
struct AgentringApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    init() {
        UITestSupport.applyLaunchArguments()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}

struct RootView: View {
    @Environment(\.scenePhase) private var scenePhase
    private let model = AppModel.shared
    private let calls = CallCoordinator.shared

    var body: some View {
        Group {
            switch model.route {
            case .onboarding: OnboardingFlow()
            case .main: HomeView()
            }
        }
        .tint(Palette.graphite)
        .fullScreenCover(isPresented: callPresented) {
            CallScreen()
        }
        .sheet(item: approval) { ApprovalView(approval: $0) }
        .modelContainer(MessageStore.shared.container)
        .onChange(of: scenePhase, initial: true) { updateSocket() }
        .onChange(of: callIdle) { updateSocket() }
        .onChange(of: model.route) { updateSocket() }
    }

    private var callIdle: Bool {
        if case .idle = calls.phase { return true }
        return false
    }

    private var approval: Binding<PendingApproval?> {
        Binding(get: { model.approval }, set: { model.approval = $0 })
    }

    private var callPresented: Binding<Bool> {
        Binding(get: { !callIdle }, set: { _ in })
    }

    /// The socket runs in the foreground, and in the background only while a call needs it
    /// (CallKit keeps the app alive then). Otherwise pushes take over.
    private func updateSocket() {
        if scenePhase == .active { PairingStore.shared.reloadIfNeeded() }
        guard model.route == .main else { return }
        if scenePhase == .active || !callIdle {
            EventSync.shared.start()
        } else if scenePhase == .background {
            EventSync.shared.stop()
        }
        if scenePhase == .active {
            TokenStore.shared.uploadIfNeeded(force: true)
        }
    }
}
