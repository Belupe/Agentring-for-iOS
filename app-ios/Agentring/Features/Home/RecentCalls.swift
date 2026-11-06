import AgentringKit
import Observation
import SwiftUI

/// `GET /v1/calls` for the Home panel.
@MainActor @Observable final class RecentCalls {
    enum State {
        case loading
        case loaded([Call])
        case failed(String)
    }

    private(set) var state: State = .loading

    func load() async {
        guard let pairing = PairingStore.shared.current else { return }
        do {
            let list = try await pairing.api().listCalls(limit: 10)
            state = .loaded(list.calls)
        } catch let e as RelayAPIError where e.isUnauthorized {
            AppModel.shared.handleRevoked()
        } catch {
            // Keep showing what we had; only an empty panel turns into an error.
            if case .loaded(let calls) = state, !calls.isEmpty { return }
            state = .failed(ErrorText.describe(error, host: pairing.relayHost))
        }
    }
}

struct RecentCallsSection: View {
    let recent: RecentCalls
    let agentName: String

    var body: some View {
        PanelSection(title: "Recent calls", padding: 0) {
            switch recent.state {
            case .loading:
                LoadingRow("Loading calls")
            case .failed(let message):
                ErrorBanner(message, onRetry: { Task { await recent.load() } })
                    .padding(Theme.Spacing.s)
            case .loaded(let calls) where calls.isEmpty:
                EmptyStateView("No calls yet",
                               message: "Calls with \(agentName) show up here. Run agentring call \"test\" on its computer to try one.",
                               systemImage: "phone")
            case .loaded(let calls):
                VStack(spacing: 0) {
                    ForEach(Array(calls.enumerated()), id: \.element.callID) { index, call in
                        if index > 0 { HairlineDivider().padding(.leading, Theme.Spacing.l) }
                        CallRow(call: call)
                    }
                }
            }
        }
    }
}

private struct CallRow: View {
    let call: Call

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.m) {
            Image(systemName: call.direction == .agentToUser ? "phone.arrow.down.left" : "phone.arrow.up.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(missed ? Palette.signal : Palette.mutedText)
                .frame(width: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
                Group {
                    if let reason = call.reason, !reason.isEmpty {
                        Text(verbatim: reason)
                    } else {
                        Text(call.direction == .agentToUser ? "Call from the agent" : "Call to the agent")
                    }
                }
                .font(Theme.Fonts.body)
                .foregroundStyle(Palette.graphite)
                .lineLimit(2)
                HStack(spacing: Theme.Spacing.s) {
                    if call.priority == .urgent {
                        Text("Urgent").font(Theme.Fonts.caption.weight(.semibold)).foregroundStyle(Palette.signal)
                    }
                    Text(stateText)
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(missed ? Palette.signal : Palette.mutedText)
                    if let ms = call.durationMs, ms > 0 {
                        Text(verbatim: Clock.duration(ms: ms))
                            .font(Theme.Fonts.caption.monospacedDigit())
                            .foregroundStyle(Palette.mutedText)
                    }
                }
            }
            Spacer(minLength: Theme.Spacing.s)
            Text(verbatim: Clock.stamp(ms: call.createdAt))
                .identifierStyle(.footnote)
        }
        .padding(.horizontal, Theme.Spacing.l)
        .padding(.vertical, Theme.Spacing.m)
        .accessibilityElement(children: .combine)
    }

    private var missed: Bool { call.state == .missed }

    private var stateText: LocalizedStringKey {
        switch call.state {
        case .ringing: "Ringing"
        case .active: "In progress"
        case .ended: "Ended"
        case .missed: "Missed"
        case .declined: "Declined"
        case .canceled: "Canceled"
        default: LocalizedStringKey(call.state.rawValue)
        }
    }
}
