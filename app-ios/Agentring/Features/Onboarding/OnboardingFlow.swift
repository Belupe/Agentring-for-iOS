import SwiftUI

/// Welcome, permissions, pairing, done. A revoked phone starts at pairing; a phone that paired but
/// did not finish starts at done.
struct OnboardingFlow: View {
    enum Step: Hashable {
        case welcome, permissions, pair, done
    }

    @State private var step: Step

    init() {
        if PairingStore.shared.current != nil {
            _step = State(initialValue: .done)
        } else if AppModel.shared.revokedNotice {
            _step = State(initialValue: .pair)
        } else {
            _step = State(initialValue: .welcome)
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                switch step {
                case .welcome:
                    WelcomeView { step = .permissions }
                case .permissions:
                    PermissionsView { step = .pair }
                case .pair:
                    PairingView { step = .done }
                case .done:
                    DoneView { AppModel.shared.finishOnboarding() }
                }
            }
            .toolbar {
                if step == .permissions || step == .pair, PairingStore.shared.current == nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Back") { step = step == .pair ? .permissions : .welcome }
                    }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Palette.panel, for: .navigationBar)
        }
    }
}

struct WelcomeView: View {
    let next: () -> Void

    var body: some View {
        ScreenScroll {
            VStack(alignment: .leading, spacing: Theme.Spacing.l) {
                LogoMark(size: 72)
                    .padding(.top, Theme.Spacing.xxl)
                Text(verbatim: "agentring")
                    .font(Theme.Fonts.screenTitle)
                    .foregroundStyle(Palette.graphite)
                Text("Your agent messages you and calls this phone when it needs you, through a relay you run.")
                    .font(Theme.Fonts.body)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button("Set up this phone", action: next)
                .buttonStyle(.primary)
                .accessibilityIdentifier("welcome.setup")
        }
    }
}

struct DoneView: View {
    let finish: () -> Void
    @State private var permissions = Permissions()

    var body: some View {
        let pairing = PairingStore.shared.current
        ScreenScroll {
            VStack(alignment: .leading, spacing: Theme.Spacing.s) {
                HStack(spacing: Theme.Spacing.s) {
                    StatusLED(.ok, label: "Paired")
                    Text("Paired with \(pairing?.agentName ?? "")")
                        .font(Theme.Fonts.screenTitle)
                        .foregroundStyle(Palette.graphite)
                        .accessibilityAddTraits(.isHeader)
                }
                if let pairing {
                    Text(verbatim: pairing.relayHost).identifierStyle(.subheadline)
                }
            }
            .padding(.top, Theme.Spacing.xl)

            PanelSection(title: "Try a call") {
                VStack(alignment: .leading, spacing: Theme.Spacing.m) {
                    Text("On the computer that runs the agent:")
                        .font(Theme.Fonts.body)
                        .foregroundStyle(Palette.graphite)
                    Text(verbatim: "agentring call \"test\"")
                        .font(Theme.Fonts.identifier(.body))
                        .foregroundStyle(Palette.graphite)
                        .textSelection(.enabled)
                    Text("This phone rings like a normal call, also when locked. Answer it to talk to the agent. The reason, here \"test\", shows on the call screen.")
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.mutedText)
                        .fixedSize(horizontal: false, vertical: true)
                    HairlineDivider()
                    Text(verbatim: "agentring msg \"hello\"")
                        .font(Theme.Fonts.identifier(.body))
                        .foregroundStyle(Palette.graphite)
                        .textSelection(.enabled)
                    Text("Sends a message. You can reply from the notification.")
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.mutedText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if permissions.notifications == .denied || permissions.notifications == .notAsked {
                Text("Notifications are off, so messages only show while the app is open. Calls still ring.")
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Button("Open agentring", action: finish)
                .buttonStyle(.primary)
                .accessibilityIdentifier("done.open")
        }
        .task { await permissions.refresh() }
    }
}
