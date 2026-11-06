import SwiftUI

/// Round call control, mirroring the native phone layout: glyph in a circle, caption below.
/// Answer is graphite, not green: green belongs to the "online" LED only.
struct RoundCallButton: View {
    enum Kind: Sendable {
        case answer, hangUp, mute, speaker
    }

    let kind: Kind
    var isOn: Bool
    let action: () -> Void

    init(_ kind: Kind, isOn: Bool = false, action: @escaping () -> Void) {
        self.kind = kind
        self.isOn = isOn
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
        }
        .buttonStyle(RoundCallButtonStyle(kind: kind, isOn: isOn))
        .accessibilityAddTraits(isToggle && isOn ? .isSelected : [])
    }

    private var isToggle: Bool { kind == .mute || kind == .speaker }

    private var title: LocalizedStringKey {
        switch kind {
        case .answer: "Answer"
        case .hangUp: "End"
        case .mute: "Mute"
        case .speaker: "Speaker"
        }
    }

    private var symbol: String {
        switch kind {
        case .answer: "phone.fill"
        case .hangUp: "phone.down.fill"
        case .mute: isOn ? "mic.slash.fill" : "mic.fill"
        case .speaker: isOn ? "speaker.wave.3.fill" : "speaker.wave.1.fill"
        }
    }
}

private struct RoundCallButtonStyle: ButtonStyle {
    let kind: RoundCallButton.Kind
    let isOn: Bool

    func makeBody(configuration: Configuration) -> some View {
        CallButtonBody(configuration: configuration, kind: kind, isOn: isOn)
    }

    private struct CallButtonBody: View {
        let configuration: Configuration
        let kind: RoundCallButton.Kind
        let isOn: Bool

        @Environment(\.isFocused) private var isFocused
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.colorScheme) private var colorScheme

        var body: some View {
            let pressed = configuration.isPressed
            VStack(spacing: Theme.Spacing.s) {
                configuration.label
                    .labelStyle(.iconOnly)
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(glyph)
                    .frame(width: Theme.Metrics.callButton, height: Theme.Metrics.callButton)
                    .background(fill(pressed: pressed), in: Circle())
                    .overlay {
                        if !filled { Circle().strokeBorder(Palette.hairline, lineWidth: Theme.Metrics.hairline) }
                    }
                    .brightness(kind == .hangUp && pressed ? (colorScheme == .dark ? 0.08 : -0.08) : 0)
                    .overlay {
                        if isFocused {
                            Circle().strokeBorder(Palette.graphite, lineWidth: Theme.Metrics.focusRing).padding(-5)
                        }
                    }
                configuration.label
                    .labelStyle(.titleOnly)
                    .font(Theme.Fonts.caption)
                    .foregroundStyle(isEnabled ? Palette.graphite : Palette.mutedText)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .opacity(isEnabled ? 1 : 0.5)
            .contentShape(Rectangle())
        }

        private var filled: Bool {
            switch kind {
            case .answer, .hangUp: true
            case .mute, .speaker: isOn
            }
        }

        private func fill(pressed: Bool) -> Color {
            switch kind {
            case .hangUp: Palette.signal
            case .answer: pressed ? Palette.mutedText : Palette.graphite
            case .mute, .speaker:
                if isOn { pressed ? Palette.mutedText : Palette.graphite } else { pressed ? Palette.hairline : Palette.steel }
            }
        }

        private var glyph: Color {
            switch kind {
            case .hangUp: Palette.onSignal
            case .answer: Palette.panel
            case .mute, .speaker: isOn ? Palette.panel : Palette.graphite
            }
        }
    }
}

#Preview("Call controls, light") {
    CallControlsSample()
}

#Preview("Call controls, dark") {
    CallControlsSample().preferredColorScheme(.dark)
}

private struct CallControlsSample: View {
    @State private var muted = false
    @State private var speaker = true

    var body: some View {
        VStack(spacing: Theme.Spacing.xxl) {
            HStack(spacing: Theme.Spacing.xxl) {
                RoundCallButton(.mute, isOn: muted) { muted.toggle() }
                RoundCallButton(.speaker, isOn: speaker) { speaker.toggle() }
            }
            HStack(spacing: Theme.Spacing.xxl) {
                RoundCallButton(.hangUp) {}
                RoundCallButton(.answer) {}
            }
        }
        .padding(Theme.Spacing.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .panelBackground()
    }
}
