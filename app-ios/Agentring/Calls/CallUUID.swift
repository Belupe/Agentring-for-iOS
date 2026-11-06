import CryptoKit
import Foundation

/// CallKit needs a UUID per call; the relay has `call_…` ids. A name-based UUID (RFC 9562 v5,
/// SHA-1) maps one to the other, so the VoIP push, WebSocket events and polls all find the same call.
enum CallUUID {
    private static let namespace = UUID(uuidString: "6F1C2A4E-8B57-4D0E-9A63-0B7E5C1D2F48")!

    /// `attempt` > 0 gives a fresh UUID for the same call: CallKit may refuse a UUID it has already ended,
    /// which happens when this phone declines and later joins the same call.
    static func make(callID: String, attempt: Int = 0) -> UUID {
        let name = attempt == 0 ? callID : "\(callID)#\(attempt)"
        var data = withUnsafeBytes(of: namespace.uuid) { Data($0) }
        data.append(Data(name.utf8))
        var bytes = Array(Insecure.SHA1.hash(data: data).prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        return UUID(uuid: (bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
                           bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]))
    }
}
