import SwiftUI

/// What is about to be signed. The verb and arguments are shown as they are: the title is
/// only a description, and they are what the server will really check.
struct ApprovalView: View {
    let approval: PendingApproval
    @Environment(\.dismiss) private var dismiss
    @State private var value = ""
    @State private var working = false
    @State private var failure: String?

    private var action: ApprovalAction { approval.action }

    var body: some View {
        NavigationStack {
            ScreenScroll {
                Text(verbatim: action.title)
                    .font(Theme.Fonts.title)
                    .foregroundStyle(Palette.graphite)
                    .fixedSize(horizontal: false, vertical: true)

                PanelSection(title: "What will run", padding: 0) {
                    RowStack {
                        InfoRow(label: "Service", value: "\(action.service) (\(action.tier))", mono: true)
                        HairlineDivider()
                        InfoRow(label: "Action", value: action.verb, mono: true)
                        ForEach(action.args.keys.sorted(), id: \.self) { key in
                            HairlineDivider()
                            InfoRow(label: LocalizedStringKey(stringLiteral: key), value: action.args[key] ?? "", mono: true)
                        }
                    }
                }

                PanelSection(title: "Details") {
                    Text(verbatim: action.lines.joined(separator: "\n"))
                        .font(Theme.Fonts.identifier(.footnote))
                        .foregroundStyle(Palette.graphite)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }

                if !action.hazards.isEmpty {
                    PanelSection(title: "This service already has") {
                        Text(verbatim: action.hazards.joined(separator: "\n"))
                            .font(Theme.Fonts.identifier(.footnote))
                            .foregroundStyle(Palette.signal)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                if !action.claudeSays.isEmpty {
                    PanelSection(title: "Claude says (not verified)") {
                        Text(verbatim: action.claudeSays)
                            .font(Theme.Fonts.secondary)
                            .foregroundStyle(Palette.mutedText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                if action.needsValue {
                    PanelSection(title: "New value") {
                        VStack(alignment: .leading, spacing: Theme.Spacing.s) {
                            SecureField("Value", text: $value)
                                .textContentType(.oneTimeCode)
                            Text("It goes to the server without passing through Claude.")
                                .font(Theme.Fonts.caption)
                                .foregroundStyle(Palette.mutedText)
                        }
                    }
                }

                if let failure {
                    Text(verbatim: failure)
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.signal)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(spacing: Theme.Spacing.s) {
                    Button("Approve with Face ID") { decide(approve: true) }
                        .buttonStyle(.primary)
                        .disabled(working || (action.needsValue && value.isEmpty))
                    Button("Reject") { decide(approve: false) }
                        .buttonStyle(.destructive)
                        .disabled(working)
                }
            }
            .navigationTitle(Text("Approval"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Later") { dismiss() }
                }
            }
        }
    }

    private func decide(approve: Bool) {
        working = true
        failure = nil
        Task {
            defer { working = false }
            do {
                try await ApprovalClient.decide(approval, approve: approve, value: action.needsValue ? value : nil)
                dismiss()
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}
