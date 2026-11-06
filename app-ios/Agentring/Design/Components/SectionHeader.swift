import SwiftUI

/// Sentence-case label above a panel, with an optional LED and a machine detail on the right
/// (host, time). No uppercase tracking: the weight carries the hierarchy.
struct SectionHeader: View {
    let title: LocalizedStringKey
    var detail: String?
    var led: StatusLED.State?

    init(_ title: LocalizedStringKey, detail: String? = nil, led: StatusLED.State? = nil) {
        self.title = title
        self.detail = detail
        self.led = led
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.s) {
            if let led {
                StatusLED(led, size: 8)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
            }
            Text(title)
                .font(Theme.Fonts.sectionHeader)
                .foregroundStyle(Palette.mutedText)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: Theme.Spacing.s)
            if let detail {
                Text(verbatim: detail)
                    .identifierStyle(.caption)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        .padding(.horizontal, Theme.Spacing.xs)
        .padding(.bottom, Theme.Spacing.xs)
    }
}

#Preview("SectionHeader, light") {
    SectionHeaderSample()
}

#Preview("SectionHeader, dark") {
    SectionHeaderSample().preferredColorScheme(.dark)
}

private struct SectionHeaderSample: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xl) {
            VStack(alignment: .leading, spacing: 0) {
                SectionHeader("Relay", detail: "relay.example.net", led: .ok)
                Panel { Text(verbatim: "Connected").foregroundStyle(Palette.graphite) }
            }
            VStack(alignment: .leading, spacing: 0) {
                SectionHeader("Messages")
                Panel { Text(verbatim: "No messages").foregroundStyle(Palette.graphite) }
            }
        }
        .padding(Theme.Spacing.l)
        .frame(maxHeight: .infinity, alignment: .top)
        .panelBackground()
    }
}
