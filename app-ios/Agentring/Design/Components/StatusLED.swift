import SwiftUI

/// The identity motif: a small LED that always carries a state.
/// The pulse ring draws outside the frame (up to 0.6 x size per side); leave that room around it.
struct StatusLED: View {
    enum State: Equatable, Sendable {
        case off, ok, connecting, ringing, alert
    }

    let state: State
    var size: CGFloat
    var label: LocalizedStringKey?

    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(_ state: State, size: CGFloat = Theme.Metrics.ledSize, label: LocalizedStringKey? = nil) {
        self.state = state
        self.size = size
        self.label = label
    }

    private var diameter: CGFloat { size * scale }

    var body: some View {
        ZStack {
            pulse
            lens
        }
        .frame(width: diameter, height: diameter)
        .accessibilityElement()
        .accessibilityLabel(label.map { Text($0) } ?? state.defaultLabel)
    }

    private var lens: some View {
        Circle()
            .fill(fill)
            .overlay {
                if state != .off {
                    // Soft inner highlight, the same light source as the app icon.
                    Circle().fill(RadialGradient(
                        colors: [.white.opacity(0.5), .white.opacity(0)],
                        center: UnitPoint(x: 0.36, y: 0.32),
                        startRadius: 0, endRadius: diameter * 0.45))
                }
            }
            .overlay {
                Circle().strokeBorder(rim, lineWidth: state == .off ? max(1, diameter * 0.14) : 0.5)
            }
    }

    @ViewBuilder private var pulse: some View {
        if let period = pulsePeriod {
            let ring = Circle().stroke(fill, lineWidth: max(1, diameter * 0.12))
            if reduceMotion {
                // Reduce Motion: a static ring says "active" without moving.
                ring.scaleEffect(1.7).opacity(0.55)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { context in
                    let t = context.date.timeIntervalSinceReferenceDate
                    let phase = (t.truncatingRemainder(dividingBy: period)) / period
                    ring.scaleEffect(1 + 1.2 * phase).opacity(0.75 * (1 - phase))
                }
            }
        }
    }

    private var pulsePeriod: Double? {
        switch state {
        case .ringing: Theme.Motion.ringingPulse
        case .connecting: Theme.Motion.connectingPulse
        case .off, .ok, .alert: nil
        }
    }

    private var fill: Color {
        switch state {
        case .off: .clear
        case .ok: Palette.ok
        case .connecting: Palette.mutedText
        case .ringing, .alert: Palette.signal
        }
    }

    private var rim: Color {
        state == .off ? Palette.mutedText : .black.opacity(0.2)
    }
}

extension StatusLED.State {
    var defaultLabel: Text {
        switch self {
        case .off: Text("Offline")
        case .ok: Text("Online")
        case .connecting: Text("Connecting")
        case .ringing: Text("Ringing")
        case .alert: Text("Needs attention")
        }
    }
}

#Preview("StatusLED, light") {
    StatusLEDGallery()
}

#Preview("StatusLED, dark") {
    StatusLEDGallery().preferredColorScheme(.dark)
}

private struct StatusLEDGallery: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.l) {
            row(.off, "Relay offline")
            row(.ok, "Relay connected")
            row(.connecting, "Connecting to relay")
            row(.ringing, "homelab calling · 03:12")
            row(.alert, "Push token rejected")
            HStack(spacing: Theme.Spacing.xl) {
                StatusLED(.ringing, size: 24)
                StatusLED(.ok, size: 24)
            }
            .padding(Theme.Spacing.m)
        }
        .padding(Theme.Spacing.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .panelBackground()
    }

    private func row(_ state: StatusLED.State, _ text: String) -> some View {
        HStack(spacing: Theme.Spacing.m) {
            StatusLED(state)
            Text(verbatim: text).font(Theme.Fonts.body).foregroundStyle(Palette.graphite)
        }
    }
}
