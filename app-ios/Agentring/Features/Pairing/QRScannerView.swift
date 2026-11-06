import AVFoundation
import SwiftUI

/// Camera preview that reports the first QR code it reads. Owns an AVCaptureSession on its own
/// queue; the torch toggles through `torchOn`.
struct QRScannerView: UIViewRepresentable {
    @Binding var torchOn: Bool
    let onCode: (String) -> Void

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.session = context.coordinator.capture.session
        view.previewLayer.videoGravity = .resizeAspectFill
        context.coordinator.capture.start()
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {
        context.coordinator.onCode = onCode
        context.coordinator.capture.setTorch(torchOn)
    }

    static func dismantleUIView(_ view: PreviewView, coordinator: Coordinator) {
        coordinator.capture.stop()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onCode: onCode)
    }

    static var hasTorch: Bool {
        AVCaptureDevice.default(for: .video)?.hasTorch ?? false
    }

    static var hasCamera: Bool {
        AVCaptureDevice.default(for: .video) != nil
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    @MainActor final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        let capture = CaptureController()
        var onCode: (String) -> Void
        private var lastCode: String?

        init(onCode: @escaping (String) -> Void) {
            self.onCode = onCode
            super.init()
            capture.configure(delegate: self)
        }

        nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
                                        from connection: AVCaptureConnection) {
            let value = metadataObjects.compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }.first
            guard let value else { return }
            // The delegate queue is main (see CaptureController.configure).
            MainActor.assumeIsolated {
                guard value != lastCode else { return }
                lastCode = value
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                onCode(value)
            }
        }
    }
}

/// AVCaptureSession is not Sendable; every session call runs on `queue`.
final class CaptureController: @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "dev.agentring.capture")

    func configure(delegate: any AVCaptureMetadataOutputObjectsDelegate & Sendable) {
        queue.async {
            let session = self.session
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  session.canAddInput(input)
            else { return }
            session.beginConfiguration()
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            if session.canAddOutput(output) {
                session.addOutput(output)
                output.setMetadataObjectsDelegate(delegate, queue: .main)
                if output.availableMetadataObjectTypes.contains(.qr) { output.metadataObjectTypes = [.qr] }
            }
            session.commitConfiguration()
        }
    }

    func start() {
        queue.async { if !self.session.isRunning { self.session.startRunning() } }
    }

    func stop() {
        queue.async { if self.session.isRunning { self.session.stopRunning() } }
        setTorch(false)
    }

    func setTorch(_ on: Bool) {
        queue.async {
            guard let device = AVCaptureDevice.default(for: .video), device.hasTorch,
                  (device.torchMode == .on) != on,
                  (try? device.lockForConfiguration()) != nil
            else { return }
            device.torchMode = on ? .on : .off
            device.unlockForConfiguration()
        }
    }
}
