import AgentringKit
import SwiftUI

/// The panel: relay and agent state, the call button, a call to join, messages, recent calls.
struct HomeView: View {
    @Bindable private var model = AppModel.shared
    private let sync = EventSync.shared
    private let calls = CallCoordinator.shared
    private let messages = MessageStore.shared

    @State private var recent = RecentCalls()
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        NavigationStack(path: $model.path) {
            ScreenScroll {
                statusPanel
                if let callID = calls.joinableCallID {
                    JoinBanner(agentName: agentName) {
                        Task { await calls.join(callID: callID) }
                    }
                }
                callSection
                messagesEntry
                RecentCallsSection(recent: recent, agentName: agentName)
            }
            .refreshable { await refresh() }
            .navigationTitle(Text(verbatim: "agentring"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Palette.panel, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: Theme.Spacing.s) {
                        LogoMark(size: 22)
                        Text(verbatim: "agentring").font(Theme.Fonts.title).foregroundStyle(Palette.graphite)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink(value: HomeDestination.settings) {
                        Image(systemName: "gearshape")
                            .foregroundStyle(Palette.graphite)
                            .frame(minWidth: Theme.Metrics.minTapTarget, minHeight: Theme.Metrics.minTapTarget)
                    }
                    .accessibilityLabel(Text("Settings"))
                    .accessibilityIdentifier("home.settings")
                }
            }
            .navigationDestination(for: HomeDestination.self) { destination in
                switch destination {
                case .messages: MessagesView()
                case .settings: SettingsView()
                }
            }
        }
        .task { await refresh() }
        .onChange(of: callIdle) { if callIdle { Task { await recent.load() } } }
        .onChange(of: sync.connected) { if sync.connected { Task { await recent.load() } } }
    }

    private var agentName: String {
        PairingStore.shared.current?.agentName ?? String(localized: "the agent")
    }

    private var callIdle: Bool {
        if case .idle = calls.phase { return true }
        return false
    }

    private func refresh() async {
        await calls.refreshJoinable()
        await recent.load()
    }

    // MARK: - Status

    private var statusPanel: some View {
        Panel(padding: 0) {
            VStack(spacing: 0) {
                StatusLine(
                    led: relayLED,
                    title: Text("Relay"),
                    state: relayState,
                    detail: PairingStore.shared.current?.relayHost)
                .accessibilityIdentifier("home.relay")
                HairlineDivider().padding(.leading, Theme.Spacing.l)
                StatusLine(
                    led: agentLED,
                    title: Text(verbatim: agentName),
                    state: agentState,
                    detail: nil)
                .accessibilityIdentifier("home.agent")
            }
        }
    }

    private var relayLED: StatusLED.State {
        switch sync.socketState {
        case .connected: .ok
        case .connecting: .connecting
        case .stopped: .off
        }
    }

    private var relayState: LocalizedStringKey {
        switch sync.socketState {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .stopped: "Offline"
        }
    }

    private var agentLED: StatusLED.State {
        guard sync.connected else { return .off }
        return sync.agentOnline ? .ok : .off
    }

    private var agentState: LocalizedStringKey {
        guard sync.connected else { return "Unknown" }
        return sync.agentOnline ? "Online" : "Offline"
    }

    // MARK: - Call

    private var canCall: Bool { sync.connected && sync.agentOnline && callIdle && !calls.isPlacingCall }

    private var callSection: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.s) {
            Button {
                Task { await calls.startOutgoingCall(reason: nil) }
            } label: {
                Label(String(localized: "Call \(agentName)"), systemImage: "phone.fill")
            }
            .buttonStyle(.primary)
            .disabled(!canCall)
            .accessibilityIdentifier("home.call")
            if let reason = callBlockedReason {
                Text(reason)
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("home.callBlocked")
            }
            if let error = calls.lastError {
                ErrorBanner(error, onDismiss: { calls.lastError = nil })
                    .accessibilityIdentifier("home.callError")
            }
        }
    }

    private var callBlockedReason: String? {
        if !callIdle { return String(localized: "You are on a call.") }
        if !sync.connected { return String(localized: "Not connected to your relay.") }
        if !sync.agentOnline { return String(localized: "\(agentName) is offline. Start the agentring daemon on its computer.") }
        return nil
    }

    // MARK: - Messages

    @ViewBuilder private var unreadBadge: some View {
        if messages.unreadCount > 0 {
            HStack(spacing: Theme.Spacing.s) {
                StatusLED(.alert, label: "Unread")
                Text("\(messages.unreadCount) unread")
                    .font(Theme.Fonts.secondary.monospacedDigit())
                    .foregroundStyle(Palette.graphite)
            }
        }
    }

    private var messagesEntry: some View {
        NavigationLink(value: HomeDestination.messages) {
            HStack(spacing: Theme.Spacing.m) {
                Image(systemName: "text.bubble")
                    .foregroundStyle(Palette.graphite)
                    .accessibilityHidden(true)
                // At accessibility sizes the unread count goes under the title instead of beside it.
                VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                    Text("Messages")
                        .font(Theme.Fonts.title)
                        .foregroundStyle(Palette.graphite)
                    if typeSize.isAccessibilitySize { unreadBadge }
                }
                Spacer(minLength: Theme.Spacing.s)
                if !typeSize.isAccessibilitySize { unreadBadge }
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.mutedText)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, Theme.Spacing.l)
            .padding(.vertical, Theme.Spacing.m)
            .frame(minHeight: Theme.Metrics.minTapTarget)
            .panelSurface()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("home.messages")
    }
}

private struct StatusLine: View {
    let led: StatusLED.State
    let title: Text
    let state: LocalizedStringKey
    let detail: String?

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // At accessibility sizes the host moves under the state, so neither gets squeezed.
        let stacked = typeSize.isAccessibilitySize
        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.m) {
            StatusLED(led, label: state)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
                title
                    .font(Theme.Fonts.title)
                    .foregroundStyle(Palette.graphite)
                Text(state)
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
                if stacked, let detail { hostText(detail) }
            }
            Spacer(minLength: Theme.Spacing.s)
            if !stacked, let detail { hostText(detail) }
        }
        .padding(.horizontal, Theme.Spacing.l)
        .padding(.vertical, Theme.Spacing.m)
        .accessibilityElement(children: .combine)
    }

    private func hostText(_ host: String) -> some View {
        Text(verbatim: host)
            .identifierStyle(.footnote)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .truncationMode(.middle)
    }
}

/// Another phone is on an agent call: this one can join.
private struct JoinBanner: View {
    let agentName: String
    let join: () -> Void

    var body: some View {
        HStack(spacing: Theme.Spacing.m) {
            StatusLED(.ringing, label: "Call in progress")
            Text("Call in progress with \(agentName)")
                .font(Theme.Fonts.body.weight(.semibold))
                .foregroundStyle(Palette.graphite)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: Theme.Spacing.s)
            Button("Join", action: join)
                .buttonStyle(.primary(fullWidth: false))
        }
        .padding(Theme.Spacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .panelSurface(border: Palette.signal)
    }
}
