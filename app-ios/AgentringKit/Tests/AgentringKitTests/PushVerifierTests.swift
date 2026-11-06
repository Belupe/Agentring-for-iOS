import Foundation
import Testing
@testable import AgentringKit

@Suite struct PushVerifierTests {
    struct Vector: Decodable {
        let pushSecret: String
        let data: [String: String]
        enum CodingKeys: String, CodingKey {
            case pushSecret = "push_secret"
            case data
        }
    }

    let vector: Vector
    var relayID: String { vector.data["relay_id"]! }

    init() throws {
        vector = try JSONDecoder().decode(Vector.self, from: Fixtures.data("examples/push/signature-vector.json"))
    }

    @Test func signatureMatchesSharedVector() {
        #expect(PushVerifier.sign(pushSecret: vector.pushSecret, event: vector.data["event"]!) == vector.data["sig"])
    }

    @Test func verifiesStringMap() {
        let event = PushVerifier.verify(vector.data, pushSecret: vector.pushSecret, relayID: relayID)
        guard case .msgNew(let msg) = event else { Issue.record("expected msg.new"); return }
        #expect(msg.text == "Build finished ✅")
    }

    @Test func verifiesAPNsUserInfo() {
        var userInfo: [AnyHashable: Any] = [
            "aps": ["alert": ["title": "agentring", "body": "New message"], "mutable-content": 1],
        ]
        for (k, v) in vector.data { userInfo[k] = v }
        #expect(PushVerifier.verify(userInfo, pushSecret: vector.pushSecret, relayID: relayID)?.type == "msg.new")
    }

    @Test func rejectsWrongRelay() {
        #expect(PushVerifier.check(vector.data, pushSecret: vector.pushSecret, relayID: "rly_other") == .failure(.wrongRelay))
    }

    @Test func rejectsTamperedEvent() {
        var d = vector.data
        d["event"] = d["event"]!.replacingOccurrences(of: "Build", with: "Evil")
        #expect(PushVerifier.check(d, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.badSignature))
    }

    @Test func rejectsReformattedEvent() {
        // The signature covers the exact bytes, so even equivalent JSON must fail.
        var d = vector.data
        d["event"] = d["event"]!.replacingOccurrences(of: ",", with: ", ")
        #expect(PushVerifier.check(d, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.badSignature))
    }

    @Test func rejectsMissingOrGarbledFields() {
        var noSig = vector.data
        noSig["sig"] = nil
        #expect(PushVerifier.check(noSig, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.missingSignature))

        var badSig = vector.data
        badSig["sig"] = "not base64!"
        #expect(PushVerifier.check(badSig, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.badSignature))

        var shortSig = vector.data
        shortSig["sig"] = String(vector.data["sig"]!.dropLast(4))
        #expect(PushVerifier.check(shortSig, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.badSignature))

        var v2 = vector.data
        v2["v"] = "2"
        #expect(PushVerifier.check(v2, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.unsupportedVersion("2")))

        var noEvent = vector.data
        noEvent["event"] = nil
        #expect(PushVerifier.check(noEvent, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.missingEvent))

        #expect(PushVerifier.check(vector.data, pushSecret: "r8Vx0m3cJ5a1n1wYg7Kc9b2dE4fH6iL8oP0rS2tU4vA", relayID: relayID) == .failure(.badSignature))
    }

    @Test func rejectsSignedButMalformedEvent() throws {
        let event = "not json"
        var d = vector.data
        d["event"] = event
        d["sig"] = PushVerifier.sign(pushSecret: vector.pushSecret, event: event)
        #expect(PushVerifier.check(d, pushSecret: vector.pushSecret, relayID: relayID) == .failure(.malformedEvent))
    }

    @Test func ignoresNonStringValues() {
        var userInfo: [AnyHashable: Any] = [:]
        for (k, v) in vector.data { userInfo[k] = v }
        userInfo["v"] = 1
        #expect(PushVerifier.verify(userInfo, pushSecret: vector.pushSecret, relayID: relayID) == nil)
    }

    @Test func base64URL() {
        let bytes = Data([0xfb, 0xff, 0xfe, 0x00])
        #expect(Base64URL.encode(bytes) == "-__-AA")
        #expect(Base64URL.decode("-__-AA") == bytes)
        #expect(Base64URL.decode("-__-AA==") == bytes)
        #expect(Base64URL.decode("+//+AA") == nil)
    }
}
