import SwiftUI
import UIKit

/// Creates the key and shows what has to reach approvers.json on the server. That step is by hand
/// on purpose: anything the server could do on its own, a compromised server could do too.
struct ApprovalSettingsSection: View {
    @State private var baseURL = ApprovalClient.baseURL
    @State private var failure: String?
    @State private var keyVersion = 0

    var body: some View {
        PanelSection(title: "Repair approvals") {
            VStack(alignment: .leading, spacing: Theme.Spacing.m) {
                Text("Risky repairs wait for a signature made on this phone with Face ID.")
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
                TextField("https://vigia.example.com", text: $baseURL)
                    .font(Theme.Fonts.identifier(.footnote))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .onChange(of: baseURL) { ApprovalClient.baseURL = baseURL }
                    .accessibilityLabel(Text("Vigía address"))

                if let publicKey = ApprovalKey.publicKey, let fingerprint = ApprovalKey.fingerprint {
                    InfoRow(label: "Device ID", value: ApprovalKey.deviceID ?? "", mono: true)
                    Text("Fingerprint")
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(Palette.mutedText)
                    Text(verbatim: Self.blocks(of: fingerprint))
                        .font(Theme.Fonts.identifier(.footnote))
                        .foregroundStyle(Palette.graphite)
                        .lineLimit(4)
                        .minimumScaleFactor(0.4)
                        .textSelection(.enabled)
                    Text("On the server, as root: vigia-approver add with this key. Compare the fingerprint it prints with this one and type match only if they are the same.")
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(Palette.mutedText)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Copy public key") { UIPasteboard.general.string = publicKey }
                        .buttonStyle(.secondary(fullWidth: false))
                } else {
                    Button("Create approval key") { create() }
                        .buttonStyle(.secondary(fullWidth: false))
                }
                if let failure {
                    Text(verbatim: failure)
                        .font(Theme.Fonts.secondary)
                        .foregroundStyle(Palette.signal)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .id(keyVersion)
        }
    }

    /// One block of 16 per line. Left to wrap, Text puts a hyphen that isn't in the value on a screen
    /// made for comparing characters; four lines at most make it shrink before it breaks a block.
    private static func blocks(of fingerprint: String) -> String {
        let characters = Array(fingerprint)
        return stride(from: 0, to: characters.count, by: 16)
            .map { String(characters[$0..<min($0 + 16, characters.count)]) }
            .joined(separator: "\n")
    }

    private func create() {
        do {
            try ApprovalKey.create()
            failure = nil
            keyVersion += 1
        } catch {
            failure = error.localizedDescription
        }
    }
}
