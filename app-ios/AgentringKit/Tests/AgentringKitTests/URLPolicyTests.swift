import Foundation
import Testing
@testable import AgentringKit

@Suite struct URLPolicyTests {
    @Test func qrPayloadParses() throws {
        let p = try QRPayload.parse(#"  {"v":1,"relay_url":"https://relay.example.com","pairing_token":"pt_abc"} "#)
        #expect(p.relayURL == "https://relay.example.com")
        #expect(p.pairingToken == "pt_abc")
        #expect(p.url?.host() == "relay.example.com")
        _ = try QRPayload.parse(#"{"v":1,"relay_url":"http://192.168.1.20:8080","pairing_token":"pt_abc"}"#)
        _ = try QRPayload.parse(#"{"v":1,"relay_url":"http://mac-mini.local:8080","pairing_token":"pt_abc"}"#)
    }

    @Test(arguments: [
        "hello",
        "",
        #"{"v":2,"relay_url":"https://x","pairing_token":"pt_abc"}"#,
        #"{"v":1,"relay_url":"http://relay.example.com","pairing_token":"pt_abc"}"#,
        #"{"v":1,"relay_url":"ftp://x","pairing_token":"pt_abc"}"#,
        #"{"v":1,"relay_url":"https://x","pairing_token":"nope"}"#,
        #"{"v":1,"relay_url":"https://x"}"#,
    ])
    func qrPayloadRejects(_ raw: String) {
        #expect(throws: QRPayload.InvalidPayload.self) { try QRPayload.parse(raw) }
    }

    @Test func qrPayloadMessages() {
        #expect(throws: QRPayload.InvalidPayload(message: "Invalid pairing token")) {
            try QRPayload.parse(#"{"v":1,"relay_url":"https://x","pairing_token":"nope"}"#)
        }
        #expect(throws: QRPayload.InvalidPayload(message: "Unsupported pairing code version 2; update the app")) {
            try QRPayload.parse(#"{"v":2,"relay_url":"https://x","pairing_token":"pt_a"}"#)
        }
    }

    @Test func relayURLPolicy() throws {
        try RelayURLPolicy.check("https://relay.example.com")
        try RelayURLPolicy.check("http://10.0.2.2:8080")
        try RelayURLPolicy.check("http://localhost:8080")
        try RelayURLPolicy.check("http://[::1]:8080")
        for bad in ["http://relay.example.com", "http://8.8.8.8", "ws://localhost", "not a url", "https://"] {
            #expect(throws: URLPolicyError.self, "\(bad)") { try RelayURLPolicy.check(bad) }
        }
    }

    @Test func liveKitURLPolicy() throws {
        try RelayURLPolicy.checkLiveKit("wss://relay.example.com")
        try RelayURLPolicy.checkLiveKit("ws://localhost:7880")
        try RelayURLPolicy.checkLiveKit("ws://192.168.1.10:7880")
        for bad in ["ws://relay.example.com", "http://8.8.8.8", "ftp://x", "not a url"] {
            #expect(throws: URLPolicyError.self, "\(bad)") { try RelayURLPolicy.checkLiveKit(bad) }
        }
    }

    @Test func privateHosts() {
        for host in ["localhost", "LOCALHOST", "box.local", "::1", "[::1]", "10.1.2.3", "127.0.0.1", "192.168.86.45",
                     "172.16.0.1", "172.20.0.1", "172.31.255.255", "100.64.0.1", "100.127.1.1"] {
            #expect(RelayURLPolicy.isPrivateHost(host), "\(host)")
        }
        for host in ["8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.0.1", "100.128.0.1", "1.2.3", "10.0.0.256",
                     "relay.example.com", "10.0.0.1.5", "local"] {
            #expect(!RelayURLPolicy.isPrivateHost(host), "\(host)")
        }
    }
}
