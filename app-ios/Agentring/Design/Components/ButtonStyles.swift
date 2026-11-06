import SwiftUI

/// Filled graphite. One per screen: the action the screen exists for.
struct PrimaryButtonStyle: ButtonStyle {
    var fullWidth = true

    func makeBody(configuration: Configuration) -> some View {
        StyledButton(configuration: configuration, fullWidth: fullWidth) { pressed, enabled in
            guard enabled else { return .init(fill: Palette.steel, label: Palette.mutedText, border: Palette.hairline) }
            // Pressed drops to muted text: panel-coloured label still reads at 6:1 or more.
            return .init(fill: pressed ? Palette.mutedText : Palette.graphite, label: Palette.panel, border: nil)
        }
    }
}

/// Steel fill with a hairline. The graphite label identifies the control.
struct SecondaryButtonStyle: ButtonStyle {
    var fullWidth = true

    func makeBody(configuration: Configuration) -> some View {
        StyledButton(configuration: configuration, fullWidth: fullWidth) { pressed, enabled in
            .init(fill: pressed ? Palette.hairline : Palette.steel,
                  label: enabled ? Palette.graphite : Palette.mutedText,
                  border: Palette.hairline)
        }
    }
}

/// Outlined in signal red, filled while pressed so the destructive action feels armed.
/// For unpair, decline, end call. Signal red stays reserved for calls and alerts.
struct DestructiveButtonStyle: ButtonStyle {
    var fullWidth = true

    func makeBody(configuration: Configuration) -> some View {
        StyledButton(configuration: configuration, fullWidth: fullWidth) { pressed, enabled in
            guard enabled else { return .init(fill: Palette.steel, label: Palette.mutedText, border: Palette.hairline) }
            return pressed
                ? .init(fill: Palette.signal, label: Palette.onSignal, border: nil)
                : .init(fill: Palette.steel, label: Palette.signal, border: Palette.signal)
        }
    }
}

extension ButtonStyle where Self == PrimaryButtonStyle {
    static var primary: PrimaryButtonStyle { .init() }
    static func primary(fullWidth: Bool) -> PrimaryButtonStyle { .init(fullWidth: fullWidth) }
}

extension ButtonStyle where Self == SecondaryButtonStyle {
    static var secondary: SecondaryButtonStyle { .init() }
    static func secondary(fullWidth: Bool) -> SecondaryButtonStyle { .init(fullWidth: fullWidth) }
}

extension ButtonStyle where Self == DestructiveButtonStyle {
    static var destructive: DestructiveButtonStyle { .init() }
    static func destructive(fullWidth: Bool) -> DestructiveButtonStyle { .init(fullWidth: fullWidth) }
}

struct ButtonColors {
    var fill: Color
    var label: Color
    var border: Color?
}

/// Shared body: 44 pt minimum, 8 pt radius, focus ring for Full Keyboard Access.
private struct StyledButton: View {
    let configuration: ButtonStyleConfiguration
    let fullWidth: Bool
    let colors: (_ pressed: Bool, _ enabled: Bool) -> ButtonColors

    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.isFocused) private var isFocused

    var body: some View {
        let c = colors(configuration.isPressed, isEnabled)
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.control)
        configuration.label
            .font(Theme.Fonts.button)
            .foregroundStyle(c.label)
            .multilineTextAlignment(.center)
            .padding(.horizontal, Theme.Spacing.l)
            .padding(.vertical, Theme.Spacing.m)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: Theme.Metrics.minTapTarget)
            .background(c.fill, in: shape)
            .overlay {
                if let border = c.border {
                    shape.strokeBorder(border, lineWidth: Theme.Metrics.hairline)
                }
            }
            .overlay {
                if isFocused {
                    RoundedRectangle(cornerRadius: Theme.Radius.control + 3)
                        .strokeBorder(Palette.graphite, lineWidth: Theme.Metrics.focusRing)
                        .padding(-4)
                }
            }
            .contentShape(shape)
    }
}

#Preview("Buttons, light") {
    ButtonGallery()
}

#Preview("Buttons, dark") {
    ButtonGallery().preferredColorScheme(.dark)
}

private struct ButtonGallery: View {
    var body: some View {
        VStack(spacing: Theme.Spacing.m) {
            Button("Pair with relay") {}.buttonStyle(.primary)
            Button("Paste pairing code") {}.buttonStyle(.secondary)
            Button("Unpair this phone") {}.buttonStyle(.destructive)
            Button("Pair with relay") {}.buttonStyle(.primary).disabled(true)
            HStack {
                Button("Retry") {}.buttonStyle(.secondary(fullWidth: false))
                Button("Call agent") {}.buttonStyle(.primary(fullWidth: false))
            }
        }
        .padding(Theme.Spacing.l)
        .frame(maxHeight: .infinity, alignment: .top)
        .panelBackground()
    }
}
