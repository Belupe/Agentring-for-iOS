import SwiftUI

/// What lets a call reach a locked phone: notifications, the microphone, CallKit and Focus.
struct PermissionsView: View {
    let next: () -> Void

    @State private var permissions = Permissions()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ScreenScroll {
            VStack(alignment: .leading, spacing: Theme.Spacing.s) {
                Text("Let calls reach you")
                    .font(Theme.Fonts.screenTitle)
                    .foregroundStyle(Palette.graphite)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("permissions.title")
                Text("Your agent's calls should ring even with the phone locked. Allow what you need now; you can change it later in Settings.")
                    .font(Theme.Fonts.body)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, Theme.Spacing.l)

            Panel(padding: 0) {
                VStack(spacing: 0) {
                    PermissionRow(
                        id: "notifications",
                        title: "Notifications",
                        detail: "Messages from the agent, with a reply field on the lock screen.",
                        grant: permissions.notifications,
                        request: { await permissions.requestNotifications() })
                    HairlineDivider()
                    PermissionRow(
                        id: "microphone",
                        title: "Microphone",
                        detail: "Carries your voice on calls. Without it the agent cannot hear you.",
                        grant: permissions.microphone,
                        request: { await permissions.requestMicrophone() })
                    HairlineDivider()
                    InfoBlock(
                        systemImage: "phone",
                        title: "Calls",
                        detail: "Calls use the iPhone call screen (CallKit), so they ring on the lock screen and show in the Phone app's Recents. Nothing to allow.")
                    HairlineDivider()
                    InfoBlock(
                        systemImage: "moon",
                        title: "Focus",
                        detail: "A Focus silences calls from apps it does not allow. For urgent calls at night: Settings > Focus > pick a Focus > Apps > Add agentring.")
                }
            }

            Button("Continue", action: next)
                .buttonStyle(.primary)
                .accessibilityIdentifier("permissions.continue")
        }
        .task { await permissions.refresh() }
        .onChange(of: scenePhase) {
            if scenePhase == .active { Task { await permissions.refresh() } }
        }
    }
}

private struct PermissionRow: View {
    let id: String
    let title: LocalizedStringKey
    let detail: LocalizedStringKey
    let grant: Permissions.Grant
    let request: () async -> Void

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Spacing.m) {
            StatusLED(grant.led, label: stateLabel)
                .frame(width: Theme.Metrics.ledSize + 4)
                .padding(.top, Theme.Spacing.xs + 2)
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                Text(title).font(Theme.Fonts.title).foregroundStyle(Palette.graphite)
                Text(detail)
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
                switch grant {
                case .notAsked:
                    Button("Allow") { Task { await request() } }
                        .buttonStyle(.secondary(fullWidth: false))
                        .accessibilityIdentifier("permissions.\(id).allow")
                        .padding(.top, Theme.Spacing.xs)
                case .denied:
                    Text("Turned off for agentring.")
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.signal)
                    Button("Open Settings") { Permissions.openAppSettings() }
                        .buttonStyle(.secondary(fullWidth: false))
                        .padding(.top, Theme.Spacing.xs)
                case .granted:
                    Text("Allowed").font(Theme.Fonts.secondary).foregroundStyle(Palette.mutedText)
                        .accessibilityIdentifier("permissions.\(id).granted")
                case .unknown:
                    EmptyView()
                }
            }
            Spacer(minLength: 0)
        }
        .padding(Theme.Spacing.l)
    }

    private var stateLabel: LocalizedStringKey {
        switch grant {
        case .granted: "Allowed"
        case .denied: "Turned off"
        case .notAsked, .unknown: "Not allowed yet"
        }
    }
}

struct InfoBlock: View {
    let systemImage: String
    let title: LocalizedStringKey
    let detail: LocalizedStringKey

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Spacing.m) {
            Image(systemName: systemImage)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.mutedText)
                .frame(width: Theme.Metrics.ledSize + 4)
                .padding(.top, Theme.Spacing.xxs)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                Text(title).font(Theme.Fonts.title).foregroundStyle(Palette.graphite)
                Text(detail)
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(Theme.Spacing.l)
        .accessibilityElement(children: .combine)
    }
}
