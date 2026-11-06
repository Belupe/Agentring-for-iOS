import SwiftUI

/// Empty state: says why it is empty and offers the one action that fills it.
struct EmptyStateView: View {
    let title: LocalizedStringKey
    let message: LocalizedStringKey
    var systemImage: String?
    var actionTitle: LocalizedStringKey?
    var action: (() -> Void)?

    init(_ title: LocalizedStringKey, message: LocalizedStringKey, systemImage: String? = nil,
         actionTitle: LocalizedStringKey? = nil, action: (() -> Void)? = nil) {
        self.title = title
        self.message = message
        self.systemImage = systemImage
        self.actionTitle = actionTitle
        self.action = action
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.s) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.title3)
                    .foregroundStyle(Palette.mutedText)
                    .accessibilityHidden(true)
            }
            Text(title)
                .font(Theme.Fonts.title)
                .foregroundStyle(Palette.graphite)
            Text(message)
                .font(Theme.Fonts.secondary)
                .foregroundStyle(Palette.mutedText)
                .fixedSize(horizontal: false, vertical: true)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(.secondary(fullWidth: false))
                    .padding(.top, Theme.Spacing.xs)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Theme.Spacing.l)
        .accessibilityElement(children: .contain)
    }
}

/// Error banner: what failed, the machine detail (status code, host), and the way out.
struct ErrorBanner: View {
    let title: Text
    var detail: String?
    var retryTitle: LocalizedStringKey
    var onRetry: (() -> Void)?
    var onDismiss: (() -> Void)?

    init(_ title: LocalizedStringKey, detail: String? = nil, retryTitle: LocalizedStringKey = "Retry",
         onRetry: (() -> Void)? = nil, onDismiss: (() -> Void)? = nil) {
        self.init(text: Text(title), detail: detail, retryTitle: retryTitle, onRetry: onRetry, onDismiss: onDismiss)
    }

    /// For messages that arrive at runtime (server errors) and are not in the string catalog.
    @_disfavoredOverload
    init<S: StringProtocol>(_ title: S, detail: String? = nil, retryTitle: LocalizedStringKey = "Retry",
                            onRetry: (() -> Void)? = nil, onDismiss: (() -> Void)? = nil) {
        self.init(text: Text(title), detail: detail, retryTitle: retryTitle, onRetry: onRetry, onDismiss: onDismiss)
    }

    private init(text: Text, detail: String?, retryTitle: LocalizedStringKey,
                 onRetry: (() -> Void)?, onDismiss: (() -> Void)?) {
        self.title = text
        self.detail = detail
        self.retryTitle = retryTitle
        self.onRetry = onRetry
        self.onDismiss = onDismiss
    }

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Spacing.m) {
            StatusLED(.alert, label: "Error")
                .padding(.top, Theme.Spacing.xs + 1)
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                title
                    .font(Theme.Fonts.body.weight(.semibold))
                    .foregroundStyle(Palette.graphite)
                    .fixedSize(horizontal: false, vertical: true)
                if let detail {
                    Text(verbatim: detail).identifierStyle()
                }
                if let onRetry {
                    Button(retryTitle, action: onRetry)
                        .buttonStyle(.secondary(fullWidth: false))
                        .padding(.top, Theme.Spacing.xs)
                }
            }
            Spacer(minLength: 0)
            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.mutedText)
                        .frame(width: Theme.Metrics.minTapTarget, height: Theme.Metrics.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Dismiss"))
                .padding(-Theme.Spacing.m)
            }
        }
        .padding(Theme.Spacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .panelSurface(border: Palette.signal)
        .accessibilityElement(children: .contain)
    }
}

/// Loading row: the connecting LED plus what is loading. No spinner, the LED is the indicator.
struct LoadingRow: View {
    let title: LocalizedStringKey

    init(_ title: LocalizedStringKey) {
        self.title = title
    }

    var body: some View {
        HStack(spacing: Theme.Spacing.m) {
            StatusLED(.connecting)
                .accessibilityHidden(true)
            Text(title)
                .font(Theme.Fonts.secondary)
                .foregroundStyle(Palette.mutedText)
            Spacer(minLength: 0)
        }
        .padding(.vertical, Theme.Spacing.m)
        .padding(.horizontal, Theme.Spacing.l)
        .frame(minHeight: Theme.Metrics.minTapTarget)
        .accessibilityElement(children: .combine)
    }
}

#Preview("States, light") {
    StatesSample()
}

#Preview("States, dark") {
    StatesSample().preferredColorScheme(.dark)
}

private struct StatesSample: View {
    var body: some View {
        ScrollView {
            VStack(spacing: Theme.Spacing.l) {
                ErrorBanner("Relay unreachable", detail: "503 agent_offline · relay.example.net",
                            onRetry: {}, onDismiss: {})
                Panel(padding: 0) { LoadingRow("Loading messages") }
                Panel(padding: 0) {
                    EmptyStateView("No messages yet",
                                   message: "Messages from the agent show up here. You can also call it from Home.",
                                   systemImage: "tray", actionTitle: "Call agent", action: {})
                }
            }
            .padding(Theme.Spacing.l)
        }
        .panelBackground()
    }
}
