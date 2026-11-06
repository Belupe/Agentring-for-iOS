import SwiftUI

struct SettingsView: View {
    private let sync = EventSync.shared
    private let tokens = TokenStore.shared
    @State private var permissions = Permissions()
    @State private var confirmUnpair = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let pairing = PairingStore.shared.current
        ScreenScroll {
            if let pairing {
                PanelSection(title: "Relay", padding: 0) {
                    RowStack {
                        InfoRow(label: "Host", value: pairing.relayHost, mono: true)
                        HairlineDivider()
                        InfoRow(label: "Relay ID", value: pairing.relayID, mono: true)
                    }
                }
                PanelSection(title: "This phone", padding: 0) {
                    RowStack {
                        InfoRow(label: "Device ID", value: pairing.deviceID, mono: true)
                        HairlineDivider()
                        InfoRow(label: "Agent", value: pairing.agentName)
                    }
                }
            }

            ApprovalSettingsSection()

            PanelSection(title: "Diagnostics", padding: 0) {
                RowStack {
                    InfoRow(label: "Socket", value: socketText)
                    HairlineDivider()
                    InfoRow(label: "Last event seq", value: String(sync.lastSeq), mono: true)
                    HairlineDivider()
                    InfoRow(label: "APNs token", value: tokenText(tokens.apnsToken), mono: true)
                    HairlineDivider()
                    InfoRow(label: "VoIP token", value: tokenText(tokens.voipToken), mono: true)
                    HairlineDivider()
                    InfoRow(label: "APNs environment", value: SharedConfig.apnsEnvironment.rawValue, mono: true)
                    HairlineDivider()
                    InfoRow(label: "Notifications", value: grantText(permissions.notifications))
                    HairlineDivider()
                    InfoRow(label: "Microphone", value: grantText(permissions.microphone))
                    if let error = tokens.lastUploadError {
                        HairlineDivider()
                        InfoRow(label: "Token upload", value: error)
                    }
                }
            }

            PanelSection(title: "Notifications and Focus") {
                VStack(alignment: .leading, spacing: Theme.Spacing.m) {
                    Text("Messages arrive as notifications with a reply field. Calls ring through the iPhone call screen, also when locked.")
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.mutedText)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("A Focus such as Sleep silences calls from apps it does not allow, and iOS has no bypass for urgent calls. To let them ring: Settings > Focus > pick a Focus > Apps > Add agentring. Repeat for each Focus you use.")
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.mutedText)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Open notification settings") { Permissions.openNotificationSettings() }
                        .buttonStyle(.secondary(fullWidth: false))
                }
            }

            if pairing != nil {
                VStack(alignment: .leading, spacing: Theme.Spacing.s) {
                    Button("Unpair this phone") { confirmUnpair = true }
                        .buttonStyle(.destructive)
                        .accessibilityIdentifier("settings.unpair")
                    Text("Forgets the relay, its keys and the messages on this phone.")
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(Palette.mutedText)
                }
            }

            PanelSection(title: "About") {
                VStack(alignment: .leading, spacing: Theme.Spacing.m) {
                    InfoRow(label: "Version", value: versionText, mono: true)
                    HairlineDivider()
                    Text("agentring for iOS is an independent port of mutonby/agentring, licensed under the Apache License 2.0. The relay protocol and the agent side come from that project.")
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.mutedText)
                        .fixedSize(horizontal: false, vertical: true)
                    Link(destination: URL(string: "https://github.com/mutonby/agentring")!) {
                        Text(verbatim: "github.com/mutonby/agentring")
                            .font(Theme.Fonts.identifier(.subheadline))
                            .underline()
                            .foregroundStyle(Palette.graphite)
                            .frame(minHeight: Theme.Metrics.minTapTarget)
                    }
                    .accessibilityHint(Text("Opens the upstream project in Safari"))
                }
            }
        }
        .navigationTitle(Text("Settings"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Palette.panel, for: .navigationBar)
        .task { await permissions.refresh() }
        .onChange(of: scenePhase) {
            if scenePhase == .active { Task { await permissions.refresh() } }
        }
        .confirmationDialog("Unpair this phone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("Unpair", role: .destructive) { AppModel.shared.unpair() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This phone forgets the relay, its keys and its messages, and asks the relay to revoke it. If the relay can't be reached, run agentring devices revoke with the device ID shown under This phone.")
        }
    }

    private var socketText: String {
        switch sync.socketState {
        case .connected: String(localized: "Connected")
        case .connecting: String(localized: "Connecting")
        case .stopped: String(localized: "Stopped")
        }
    }

    private var versionText: String {
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        return "\(SharedConfig.appVersion) (\(build))"
    }

    private func tokenText(_ token: String?) -> String {
        guard let token else { return String(localized: "Missing") }
        return String(localized: "Present") + " · " + token.prefix(8) + "…"
    }

    private func grantText(_ grant: Permissions.Grant) -> String {
        switch grant {
        case .granted: String(localized: "Allowed")
        case .denied: String(localized: "Turned off")
        case .notAsked: String(localized: "Not asked")
        case .unknown: String(localized: "Unknown")
        }
    }
}
