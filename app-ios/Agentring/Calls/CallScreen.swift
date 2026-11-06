import SwiftUI
import UIKit

/// Full-screen call UI: incoming (in-app, when the phone is unlocked), calling the agent, connecting,
/// in call and ended. The status LED at the top is the screen's focal point and carries the call state.
struct CallScreen: View {
    private var coordinator: CallCoordinator { CallCoordinator.shared }

    var body: some View {
        let phase = coordinator.phase
        VStack(spacing: 0) {
            header(phase)
            Spacer(minLength: Theme.Spacing.xl)
            controls(phase)
        }
        .padding(.horizontal, Theme.Spacing.xl)
        .padding(.top, Theme.Spacing.xxl * 2)
        .padding(.bottom, Theme.Spacing.xxl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .panelBackground()
        .onChange(of: phase) { _, new in
            announce(new)
            updateProximity()
        }
        .onChange(of: coordinator.isSpeaker) { updateProximity() }
        .onChange(of: coordinator.audioFailed) { _, failed in
            if failed { AccessibilityNotification.Announcement(CallStrings.noAudio).post() }
        }
        .onAppear { updateProximity() }
        .onDisappear { UIDevice.current.isProximityMonitoringEnabled = false }
    }

    // MARK: Header

    private func header(_ phase: CallCoordinator.Phase) -> some View {
        let info = coordinator.info
        return VStack(spacing: Theme.Spacing.m) {
            StatusLED(ledState(phase), size: 20)
                .padding(Theme.Spacing.m) // room for the pulse ring
                .accessibilityHidden(true)
            Text(verbatim: info?.agentName ?? "")
                .font(Theme.Fonts.screenTitle)
                .foregroundStyle(Palette.graphite)
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .accessibilityAddTraits(.isHeader)
            status(phase)
            if coordinator.audioFailed {
                Text(verbatim: CallStrings.noAudio)
                    .font(Theme.Fonts.secondary.weight(.semibold))
                    .foregroundStyle(Palette.signal)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("call.noAudio")
            }
            if info?.urgent == true {
                Text(verbatim: CallStrings.urgent)
                    .font(Theme.Fonts.secondary.weight(.semibold))
                    .foregroundStyle(Palette.signal)
            }
            if let reason = info?.reason, !reason.isEmpty {
                Text(verbatim: reason)
                    .font(Theme.Fonts.body)
                    .foregroundStyle(Palette.graphite)
                    .multilineTextAlignment(.center)
                    .lineLimit(6)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, Theme.Spacing.s)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func status(_ phase: CallCoordinator.Phase) -> some View {
        switch phase {
        case .active:
            if coordinator.isReconnecting {
                statusText(CallStrings.reconnecting)
            } else if let since = coordinator.connectedAt {
                ElapsedText(since: since)
            } else {
                statusText(CallStrings.connected)
            }
        default:
            statusText(statusLine(phase))
        }
    }

    private func statusText(_ text: String) -> some View {
        Text(verbatim: text)
            .font(Theme.Fonts.secondary)
            .foregroundStyle(Palette.mutedText)
            .multilineTextAlignment(.center)
    }

    private func statusLine(_ phase: CallCoordinator.Phase) -> String {
        switch phase {
        case .idle: ""
        case .incoming: CallStrings.incoming
        case .outgoing: CallStrings.calling(coordinator.info?.agentName ?? "")
        case .connecting: CallStrings.connecting
        case .active: CallStrings.connected
        case .ended(let reason): reason
        }
    }

    private func ledState(_ phase: CallCoordinator.Phase) -> StatusLED.State {
        switch phase {
        case .incoming, .outgoing: .ringing
        case .connecting: .connecting
        case .active: coordinator.isReconnecting ? .connecting : .ok
        case .idle, .ended: .off
        }
    }

    // MARK: Controls

    @ViewBuilder private func controls(_ phase: CallCoordinator.Phase) -> some View {
        switch phase {
        case .incoming:
            HStack {
                DeclineButton { coordinator.hangUp() }
                Spacer()
                RoundCallButton(.answer) { coordinator.answer() }
            }
            .padding(.horizontal, Theme.Spacing.l)
        case .outgoing, .connecting, .active:
            let enabled: Bool = { if case .connecting = phase { false } else { true } }()
            VStack(spacing: Theme.Spacing.xxl) {
                HStack(spacing: Theme.Spacing.xxl * 1.5) {
                    RoundCallButton(.mute, isOn: coordinator.isMuted) { coordinator.setMuted(!coordinator.isMuted) }
                        .disabled(!enabled)
                    RoundCallButton(.speaker, isOn: coordinator.isSpeaker) { coordinator.setSpeaker(!coordinator.isSpeaker) }
                        .disabled(!enabled)
                }
                RoundCallButton(.hangUp) { coordinator.hangUp() }
            }
        case .idle, .ended:
            // Keeps the header where it was while the ended state lingers.
            Color.clear.frame(height: Theme.Metrics.callButton + Theme.Spacing.xl)
        }
    }

    // MARK: System integration

    private func announce(_ phase: CallCoordinator.Phase) {
        let text: String
        switch phase {
        case .active: text = CallStrings.connected
        case .ended(let reason): text = reason
        case .connecting: text = CallStrings.connecting
        default: return
        }
        AccessibilityNotification.Announcement(text).post()
    }

    /// Screen off at the ear while the call uses the receiver.
    private func updateProximity() {
        let inCall: Bool
        switch coordinator.phase {
        case .outgoing, .connecting, .active: inCall = true
        default: inCall = false
        }
        UIDevice.current.isProximityMonitoringEnabled = inCall && !coordinator.isSpeaker
    }
}

/// Call duration, ticking once a second, with monospaced digits so it does not jitter.
private struct ElapsedText: View {
    let since: Date

    var body: some View {
        TimelineView(.periodic(from: since, by: 1)) { context in
            let seconds = max(0, Int(context.date.timeIntervalSince(since)))
            let duration = Duration.seconds(seconds)
            Text(verbatim: duration.formatted(.time(pattern: seconds >= 3600 ? .hourMinuteSecond : .minuteSecond)))
                .font(Theme.Fonts.timer)
                .foregroundStyle(Palette.mutedText)
                .accessibilityLabel(Text(verbatim: CallStrings.durationLabel))
                .accessibilityValue(Text(verbatim: duration.formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))))
                .accessibilityAddTraits(.updatesFrequently)
        }
    }
}

/// Decline mirrors the hang-up control (signal red circle) with its own caption. RoundCallButton's
/// `.hangUp` reads "End", which is the wrong word before the call is answered.
private struct DeclineButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label(CallStrings.decline, systemImage: "phone.down.fill")
        }
        .buttonStyle(DeclineButtonStyle())
    }
}

private struct DeclineButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        DeclineBody(configuration: configuration)
    }

    private struct DeclineBody: View {
        let configuration: Configuration
        @Environment(\.isFocused) private var isFocused
        @Environment(\.colorScheme) private var colorScheme

        var body: some View {
            VStack(spacing: Theme.Spacing.s) {
                configuration.label
                    .labelStyle(.iconOnly)
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Palette.onSignal)
                    .frame(width: Theme.Metrics.callButton, height: Theme.Metrics.callButton)
                    .background(Palette.signal, in: Circle())
                    .brightness(configuration.isPressed ? (colorScheme == .dark ? 0.08 : -0.08) : 0)
                    .overlay {
                        if isFocused {
                            Circle().strokeBorder(Palette.graphite, lineWidth: Theme.Metrics.focusRing).padding(-5)
                        }
                    }
                configuration.label
                    .labelStyle(.titleOnly)
                    .font(Theme.Fonts.caption)
                    .foregroundStyle(Palette.graphite)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .contentShape(Rectangle())
        }
    }
}
