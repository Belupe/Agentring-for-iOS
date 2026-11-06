import Foundation
import Security

/// Keychain storage for the device JWT and the push secret, in the keychain group shared with the
/// Notification Service Extension. Items use AfterFirstUnlock so the extension and the VoIP push
/// handler can read them while the phone is locked. Compiled into both targets.
enum SecretStore {
    enum Key: String, CaseIterable, Sendable {
        case deviceJWT = "device_jwt"
        case pushSecret = "push_secret"
    }

    struct KeychainError: Error, LocalizedError {
        let status: OSStatus
        var errorDescription: String? {
            (SecCopyErrorMessageString(status, nil) as String?) ?? "Keychain error \(status)"
        }
    }

    private static let service = "dev.agentring.secrets"

    static func read(_ key: Key) -> String? {
        for group in groups() {
            var query = baseQuery(key, group: group)
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            if SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess,
               let data = out as? Data, let s = String(data: data, encoding: .utf8) {
                return s
            }
        }
        return nil
    }

    static func write(_ value: String, for key: Key) throws {
        let data = Data(value.utf8)
        var lastStatus: OSStatus = errSecSuccess
        for group in groups() {
            var item = baseQuery(key, group: group)
            lastStatus = SecItemUpdate(item as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            if lastStatus == errSecItemNotFound {
                item[kSecValueData as String] = data
                item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                lastStatus = SecItemAdd(item as CFDictionary, nil)
            }
            if lastStatus == errSecSuccess { return }
            // errSecMissingEntitlement: unsigned build without the shared group; try the default one.
            if lastStatus != errSecMissingEntitlement { break }
        }
        throw KeychainError(status: lastStatus)
    }

    static func delete(_ key: Key) {
        for group in groups() {
            SecItemDelete(baseQuery(key, group: group) as CFDictionary)
        }
    }

    static func clear() {
        Key.allCases.forEach(delete)
    }

    /// The shared group first, then the app's default group (nil).
    private static func groups() -> [String?] {
        if let g = SharedConfig.keychainGroup { return [g, nil] }
        return [nil]
    }

    private static func baseQuery(_ key: Key, group: String?) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.rawValue,
        ]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }
}
