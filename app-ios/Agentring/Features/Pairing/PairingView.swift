import AgentringKit
import AVFoundation
import SwiftUI

/// Scan the QR code from `agentring pair`, or paste the code it prints.
struct PairingView: View {
    let paired: () -> Void

    enum Phase: Equatable {
        case idle
        case pairing(host: String)
        case failed(message: String, detail: String?)
    }

    @State private var phase: Phase = .idle
    @State private var code = UITestSupport.pairingPayload ?? ""
    @State private var camera: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var torchOn = false
    @State private var scanAttempt = 0
    @FocusState private var codeFocused: Bool

    private var busy: Bool {
        if case .pairing = phase { return true }
        return false
    }

    var body: some View {
        ScreenScroll {
            if AppModel.shared.revokedNotice {
                ErrorBanner("This phone was unpaired. The relay no longer accepts it; pair it again with a new code.")
            }

            VStack(alignment: .leading, spacing: Theme.Spacing.s) {
                Text("Pair with your relay")
                    .font(Theme.Fonts.screenTitle)
                    .foregroundStyle(Palette.graphite)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("pairing.title")
                Text("On the computer that runs the agent, run `agentring pair` and scan the QR code it shows.")
                    .font(Theme.Fonts.body)
                    .foregroundStyle(Palette.mutedText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, Theme.Spacing.l)

            scanner

            PanelSection(title: "Or paste the code") {
                VStack(alignment: .leading, spacing: Theme.Spacing.m) {
                    TextField("Pairing code", text: $code, prompt: Text("Paste the code from agentring pair").foregroundStyle(Palette.mutedText), axis: .vertical)
                        .font(Theme.Fonts.identifier(.subheadline))
                        .foregroundStyle(Palette.graphite)
                        .lineLimit(2...5)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($codeFocused)
                        .accessibilityIdentifier("pairing.code")
                        .padding(Theme.Spacing.m)
                        .background(Palette.panel, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control)
                            .strokeBorder(codeFocused ? Palette.graphite : Palette.mutedText, lineWidth: Theme.Metrics.hairline))
                    HStack(spacing: Theme.Spacing.m) {
                        PasteButton(payloadType: String.self) { strings in
                            if let first = strings.first { code = first }
                        }
                        .buttonBorderShape(.roundedRectangle(radius: Theme.Radius.control))
                        .tint(Palette.graphite)
                        .labelStyle(.titleAndIcon)
                        Spacer(minLength: 0)
                        Button("Pair") { start(code) }
                            .buttonStyle(.primary(fullWidth: false))
                            .accessibilityIdentifier("pairing.pair")
                            .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
                    }
                }
            }

            status
        }
        .onChange(of: code) { if case .failed = phase { phase = .idle } }
    }

    // MARK: - Scanner

    @ViewBuilder private var scanner: some View {
        PanelSection(title: "Scan", padding: 0) {
            Group {
                if !QRScannerView.hasCamera {
                    EmptyStateView("No camera available", message: "Paste the pairing code below instead.",
                                   systemImage: "camera")
                } else {
                    switch camera {
                    case .authorized:
                        // Paused after a result, so a failed code in view is not sent again in a loop.
                        if phase != .idle {
                            pausedPreview
                        } else {
                            QRScannerView(torchOn: $torchOn) { start($0) }
                                .id(scanAttempt)
                                .aspectRatio(1, contentMode: .fit)
                                .frame(maxHeight: 340)
                                .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.panel))
                                .overlay(alignment: .bottomTrailing) { torchButton }
                                .accessibilityLabel(Text("Camera viewfinder for the pairing QR code"))
                        }
                    case .notDetermined:
                        EmptyStateView("Camera needed to scan", message: "The camera is only used to read the pairing QR code.",
                                       systemImage: "qrcode.viewfinder", actionTitle: "Allow camera") {
                            Task {
                                _ = await AVCaptureDevice.requestAccess(for: .video)
                                camera = AVCaptureDevice.authorizationStatus(for: .video)
                            }
                        }
                    default:
                        EmptyStateView("Camera is off for agentring",
                                       message: "Allow it in Settings to scan, or paste the code below.",
                                       systemImage: "camera", actionTitle: "Open Settings") {
                            Permissions.openAppSettings()
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var pausedPreview: some View {
        Rectangle()
            .fill(Palette.panel)
            .aspectRatio(1, contentMode: .fit)
            .frame(maxHeight: 340)
            .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.panel))
            .overlay {
                Text("Scanner paused")
                    .font(Theme.Fonts.secondary)
                    .foregroundStyle(Palette.mutedText)
            }
    }

    @ViewBuilder private var torchButton: some View {
        if QRScannerView.hasTorch {
            Button {
                torchOn.toggle()
            } label: {
                Image(systemName: torchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(torchOn ? Palette.panel : Palette.graphite)
                    .frame(width: Theme.Metrics.minTapTarget, height: Theme.Metrics.minTapTarget)
                    .background(torchOn ? Palette.graphite : Palette.steel, in: Circle())
                    .overlay(Circle().strokeBorder(Palette.mutedText, lineWidth: Theme.Metrics.hairline))
            }
            .buttonStyle(.plain)
            .padding(Theme.Spacing.m)
            .accessibilityLabel(Text("Torch"))
            .accessibilityValue(torchOn ? Text("On") : Text("Off"))
        }
    }

    // MARK: - Status

    @ViewBuilder private var status: some View {
        switch phase {
        case .idle:
            EmptyView()
        case .pairing(let host):
            Panel(padding: 0) {
                VStack(alignment: .leading, spacing: 0) {
                    LoadingRow("Pairing")
                    Text(verbatim: host)
                        .identifierStyle(.subheadline)
                        .padding(.horizontal, Theme.Spacing.l)
                        .padding(.bottom, Theme.Spacing.m)
                }
            }
        case .failed(let message, let detail):
            ErrorBanner(message, detail: detail, onRetry: { retry() }, onDismiss: { phase = .idle })
                .accessibilityIdentifier("pairing.error")
        }
    }

    // MARK: - Actions

    private func start(_ raw: String) {
        guard !busy else { return }
        codeFocused = false
        let parsed: (payload: QRPayload, url: URL)
        do {
            parsed = try PairingService.parse(raw)
        } catch {
            phase = .failed(message: ErrorText.describe(error), detail: nil)
            return
        }
        let host = parsed.url.host(percentEncoded: false) ?? parsed.payload.relayURL
        torchOn = false
        phase = .pairing(host: hostWithPort(parsed.url))
        Task {
            do {
                _ = try await PairingService.pair(payload: parsed.payload, url: parsed.url)
                AppModel.shared.revokedNotice = false
                phase = .idle
                paired()
            } catch {
                phase = .failed(message: ErrorText.describe(error, host: host),
                                detail: ErrorText.detail(error, host: hostWithPort(parsed.url)))
            }
        }
    }

    private func retry() {
        phase = .idle
        if code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            scanAttempt += 1
        } else {
            start(code)
        }
    }

    private func hostWithPort(_ url: URL) -> String {
        var host = url.host(percentEncoded: false) ?? url.absoluteString
        if let port = url.port { host += ":\(port)" }
        return host
    }
}
