import SwiftUI

/// Label on the left, value on the right; machine values in SF Mono. Stacks vertically at
/// accessibility text sizes so long ids never truncate to nothing.
struct InfoRow: View {
    let label: LocalizedStringKey
    let value: String
    var mono = false

    @Environment(\.dynamicTypeSize) private var typeSize

    /// Long ids (relay and device ids) get their own line, so they never wrap mid-id.
    private var stacked: Bool { typeSize.isAccessibilitySize || (mono && value.count > 20) }

    var body: some View {
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: Theme.Spacing.xs))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Theme.Spacing.m))
        layout {
            Text(label)
                .font(Theme.Fonts.body)
                .foregroundStyle(Palette.graphite)
            if !stacked { Spacer(minLength: Theme.Spacing.s) }
            Group {
                if mono {
                    // Text hyphenates a wrapped id ("de-v_01..."), which corrupts it when copied.
                    Text(verbatim: value).identifierStyle(.subheadline)
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                } else {
                    Text(verbatim: value).font(Theme.Fonts.secondary).foregroundStyle(Palette.mutedText)
                }
            }
            .multilineTextAlignment(stacked ? .leading : .trailing)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, Theme.Spacing.m)
        .frame(minHeight: Theme.Metrics.minTapTarget)
        .accessibilityElement(children: .combine)
    }
}

/// Screen container: panel background, readable width on iPad, standard margins.
struct ScreenScroll<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Spacing.xl) {
                content
            }
            .padding(.horizontal, Theme.Spacing.l)
            .padding(.vertical, Theme.Spacing.l)
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
        }
        .panelBackground()
    }
}

/// A titled block: section header above a panel.
struct PanelSection<Content: View>: View {
    let title: LocalizedStringKey
    var detail: String?
    var led: StatusLED.State?
    var padding: CGFloat = Theme.Spacing.l
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionHeader(title, detail: detail, led: led)
            Panel(padding: padding) {
                content
            }
        }
    }
}

/// Rows inside a panel: no gaps between rows, the panel's side margins.
struct RowStack<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .padding(.horizontal, Theme.Spacing.l)
    }
}
