import SwiftUI

/// Colour tokens from DESIGN.md, backed by the colour sets in Assets.xcassets (light and dark).
/// Namespaced so they never collide with Xcode's generated asset symbols.
enum Palette {
    /// Primary text and filled controls.
    static var graphite: Color { Color("Graphite") }
    /// Grouped backgrounds and panels.
    static var steel: Color { Color("Steel") }
    /// Screen background.
    static var panel: Color { Color("Panel") }
    /// Separators and panel borders. Decorative only: below 3:1, never the sole boundary of a control.
    static var hairline: Color { Color("Hairline") }
    /// Secondary text. At least 5.5:1 on panel and steel in both modes.
    static var mutedText: Color { Color("MutedText") }
    /// The single accent: calls, urgent, alerts. Never for generic buttons or links.
    static var signal: Color { Color("Signal") }
    /// Text and glyphs on a signal fill (white in light mode, near-black in dark mode).
    static var onSignal: Color { Color("OnSignal") }
    /// Only the LED "online / connected" state. Not for text.
    static var ok: Color { Color("OK") }
}

enum Theme {
    /// 4 pt based scale. Dense screens use s/m inside panels and l/xl between them.
    enum Spacing {
        static let xxs: CGFloat = 2
        static let xs: CGFloat = 4
        static let s: CGFloat = 8
        static let m: CGFloat = 12
        static let l: CGFloat = 16
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 32
    }

    enum Radius {
        static let panel: CGFloat = 10
        static let control: CGFloat = 8
    }

    enum Metrics {
        static let minTapTarget: CGFloat = 44
        static let hairline: CGFloat = 1
        static let focusRing: CGFloat = 2
        static let callButton: CGFloat = 72
        static let ledSize: CGFloat = 10
    }

    enum Motion {
        /// Seconds per LED pulse. Ringing is quicker than connecting so the two read apart.
        static let ringingPulse: Double = 1.4
        static let connectingPulse: Double = 2.2
    }

    /// Dynamic Type styles. Weight carries hierarchy; nothing larger than title2.
    enum Fonts {
        static var screenTitle: Font { .title2.weight(.semibold) }
        static var title: Font { .headline }
        static var body: Font { .body }
        static var secondary: Font { .subheadline }
        static var caption: Font { .footnote }
        static var sectionHeader: Font { .footnote.weight(.semibold) }
        static var button: Font { .body.weight(.semibold) }
        /// Durations and clock times that change in place.
        static var timer: Font { .body.monospacedDigit() }
        /// SF Mono, for relay host, device id, call ids, log timestamps. Never headings.
        static func identifier(_ style: Font.TextStyle = .footnote) -> Font {
            .system(style, design: .monospaced)
        }
    }
}

extension View {
    /// SF Mono in muted text, selectable so hosts and ids can be copied.
    func identifierStyle(_ style: Font.TextStyle = .footnote) -> some View {
        font(Theme.Fonts.identifier(style))
            .foregroundStyle(Palette.mutedText)
            .textSelection(.enabled)
    }

    /// Screen background used by every top-level view.
    func panelBackground() -> some View {
        background(Palette.panel.ignoresSafeArea())
    }
}

#Preview("Tokens, light") {
    TokenSheet()
}

#Preview("Tokens, dark") {
    TokenSheet().preferredColorScheme(.dark)
}

private struct TokenSheet: View {
    private let swatches: [(String, Color)] = [
        ("graphite", Palette.graphite), ("steel", Palette.steel), ("panel", Palette.panel),
        ("hairline", Palette.hairline), ("mutedText", Palette.mutedText),
        ("signal", Palette.signal), ("onSignal", Palette.onSignal), ("ok", Palette.ok),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.s) {
            ForEach(swatches, id: \.0) { name, color in
                HStack(spacing: Theme.Spacing.m) {
                    RoundedRectangle(cornerRadius: Theme.Radius.control)
                        .fill(color)
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control)
                            .strokeBorder(Palette.hairline, lineWidth: Theme.Metrics.hairline))
                        .frame(width: 44, height: 28)
                    Text(verbatim: name).font(Theme.Fonts.body).foregroundStyle(Palette.graphite)
                }
            }
            Text(verbatim: "relay.example.net:8443").identifierStyle()
            Text(verbatim: "00:03:12").font(Theme.Fonts.timer).foregroundStyle(Palette.graphite)
        }
        .padding(Theme.Spacing.l)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .panelBackground()
    }
}
