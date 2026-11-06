import CryptoKit
import Foundation
import Security

/// The key that approves risky repairs. It is born in the Secure Enclave and never leaves it, and
/// each signature needs Face ID, so nothing on the server can produce one: that is the whole point.
/// Only the public half goes to the server, added by hand by someone with root.
enum ApprovalKey {
    enum Failure: LocalizedError {
        case missing
        case enclave(String)

        var errorDescription: String? {
            switch self {
            case .missing: String(localized: "This phone has no approval key yet.")
            case .enclave(let reason): reason
            }
        }
    }

    private static let tag = Data("dev.agentring.approval".utf8)
    /// ASN.1 prefix that turns a raw P-256 point into the SPKI form the server reads.
    private static let spkiPrefix = Data([
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01, 0x06, 0x08, 0x2A,
        0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    ])

    private static func privateKey() -> SecKey? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let out else { return nil }
        return (out as! SecKey)
    }

    /// Base64 of the SPKI: what goes in approvers.json.
    static var publicKey: String? {
        guard let key = privateKey(), let point = SecKeyCopyPublicKey(key).flatMap({ SecKeyCopyExternalRepresentation($0, nil) as Data? }) else {
            return nil
        }
        return (spkiPrefix + point).base64EncodedString()
    }

    /// Compared by eye at enrolment, so a tampered copy of the public key shows up.
    static var fingerprint: String? {
        guard let data = publicKey.flatMap({ Data(base64Encoded: $0) }) else { return nil }
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static var deviceID: String? { fingerprint.map { String($0.prefix(16)) } }

    static func create() throws {
        var error: Unmanaged<CFError>?
        // A new face enrolled in Face ID invalidates the key: it would otherwise inherit the power to approve.
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], &error) else {
            throw Failure.enclave(error?.takeRetainedValue().localizedDescription ?? "")
        }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag,
                kSecAttrAccessControl as String: access,
            ] as [String: Any],
        ]
        guard SecKeyCreateRandomKey(attributes as CFDictionary, &error) != nil else {
            throw Failure.enclave(error?.takeRetainedValue().localizedDescription ?? "")
        }
    }

    /// iOS asks for Face ID here. Blocks until it answers, so never call it on the main actor.
    static func sign(_ message: Data) throws -> Data {
        guard let key = privateKey() else { throw Failure.missing }
        var error: Unmanaged<CFError>?
        guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, message as CFData, &error) else {
            throw Failure.enclave(error?.takeRetainedValue().localizedDescription ?? "")
        }
        return signature as Data
    }
}
