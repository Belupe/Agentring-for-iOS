import SwiftUI

/// A rack module: steel fill and a hairline border, no shadow.
struct Panel<Content: View>: View {
    var padding: CGFloat
    @ViewBuilder var content: Content

    init(padding: CGFloat = Theme.Spacing.l, @ViewBuilder content: () -> Content) {
        self.padding = padding
        self.content = content()
    }

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .panelSurface()
    }
}

extension View {
    /// The panel surface without padding or width changes, for lists and custom layouts.
    func panelSurface(border: Color = Palette.hairline) -> some View {
        background(Palette.steel, in: RoundedRectangle(cornerRadius: Theme.Radius.panel))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.panel)
                .strokeBorder(border, lineWidth: Theme.Metrics.hairline))
    }
}

/// Hairline divider for rows inside a panel.
struct HairlineDivider: View {
    var body: some View {
        Rectangle()
            .fill(Palette.hairline)
            .frame(height: Theme.Metrics.hairline)
            .accessibilityHidden(true)
    }
}

#Preview("Panel, light") {
    PanelSample()
}

#Preview("Panel, dark") {
    PanelSample().preferredColorScheme(.dark)
}

private struct PanelSample: View {
    var body: some View {
        VStack(spacing: Theme.Spacing.l) {
            Panel {
                VStack(alignment: .leading, spacing: Theme.Spacing.s) {
                    HStack(spacing: Theme.Spacing.s) {
                        StatusLED(.ok)
                        Text(verbatim: "Relay connected").font(Theme.Fonts.title)
                            .foregroundStyle(Palette.graphite)
                    }
                    HairlineDivider()
                    Text(verbatim: "relay.example.net").identifierStyle()
                }
            }
        }
        .padding(Theme.Spacing.l)
        .frame(maxHeight: .infinity, alignment: .top)
        .panelBackground()
    }
}
