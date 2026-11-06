import Foundation
import Testing
@testable import AgentringKit

@Suite struct RelayAPITests {
    static let callJSON = #"{"call_id":"call_9","direction":"user_to_agent","state":"ringing","priority":"normal","agent_name":"Claude","created_at":1,"device_id":"dev_1"}"#
    static let joinJSON = #"{"call":\#(callJSON),"join":{"livekit_url":"wss://r","livekit_token":"t","room":"call_9","identity":"device_dev_1","expires_at":3}}"#

    let server = StubServer()

    func api(token: String? = "jwt") -> RelayAPI {
        RelayAPI(baseURL: server.baseURL.appendingPathComponent("/"), token: token, session: server.session)
    }

    func bodyObject(_ r: RecordedRequest) throws -> NSObject {
        try Fixtures.object(try #require(r.body))
    }

    @Test func pairSendsNoAuthAndIOSFields() async throws {
        server.enqueue(201, #"{"device_id":"dev_1","device_jwt":"jwt","push_secret":"c2VjcmV0","relay_id":"rly_1","agent_name":"Claude"}"#)
        let res = try await api(token: nil).pair(PairRequest(pairingToken: "pt_x", deviceName: "iPhone", voipToken: "ab", apnsEnv: .sandbox))
        #expect(res.deviceJWT == "jwt")
        #expect(res.pushSecret == "c2VjcmV0")

        let r = try #require(server.takeRequests().first)
        #expect(r.method == "POST")
        #expect(r.path == "/v1/pair")
        #expect(r.headers["Authorization"] == nil)
        #expect(r.headers["Content-Type"] == "application/json")
        #expect(r.headers["User-Agent"] == "agentring-ios")
        #expect(try bodyObject(r) == Fixtures.object(#"{"pairing_token":"pt_x","device_name":"iPhone","platform":"ios","voip_token":"ab","apns_env":"sandbox"}"#))
    }

    @Test func deviceEndpointsNeedToken() async {
        await #expect(throws: RelayAPIError.notPaired) { try await api(token: nil).status() }
        #expect(server.takeRequests().isEmpty)
        #expect(throws: RelayAPIError.notPaired) { try api(token: nil).webSocketRequest(afterSeq: 1) }
    }

    @Test func updateAPNsTokens() async throws {
        server.enqueue(204)
        try await api().updateAPNsTokens(APNsTokens(voipToken: "beef", apnsEnv: .production))
        let r = try #require(server.takeRequests().first)
        #expect(r.method == "POST")
        #expect(r.path == "/v1/device/apns")
        #expect(r.headers["Authorization"] == "Bearer jwt")
        #expect(try bodyObject(r) == Fixtures.object(#"{"voip_token":"beef","apns_env":"production"}"#))
    }

    @Test func revokeThisDevice() async throws {
        server.enqueue(204)
        try await api().revokeThisDevice()
        let r = try #require(server.takeRequests().first)
        #expect(r.method == "DELETE")
        #expect(r.path == "/v1/device")
        #expect(r.headers["Authorization"] == "Bearer jwt")
        #expect(r.body == nil || r.body?.isEmpty == true)
    }

    @Test func messages() async throws {
        server.enqueue(200, #"{"messages":[{"msg_id":"msg_1","from":"agent","text":"hi","created_at":5}],"has_more":false}"#)
        server.enqueue(200, #"{"msg_id":"msg_2","from":"agent","text":"full text","created_at":6}"#)
        server.enqueue(201, #"{"msg_id":"msg_3","from":"user","text":"ok","created_at":7,"client_msg_id":"c1","reply_to":"msg_2"}"#)
        server.enqueue(204)

        let api = api()
        let page = try await api.listMessages(after: "msg_0")
        #expect(page.messages.count == 1)
        #expect(try await api.message(id: "msg_2").text == "full text")
        #expect(try await api.postMessage(text: "ok", replyTo: "msg_2", clientMsgID: "c1").msgID == "msg_3")
        try await api.markRead(messageID: "msg_2")

        let rs = server.takeRequests()
        #expect(rs.map(\.method) == ["GET", "GET", "POST", "POST"])
        #expect(rs.map(\.path) == ["/v1/messages", "/v1/messages/msg_2", "/v1/messages", "/v1/messages/msg_2/read"])
        #expect(rs[0].query == ["after": "msg_0", "limit": "200"])
        #expect(try bodyObject(rs[2]) == Fixtures.object(#"{"text":"ok","reply_to":"msg_2","client_msg_id":"c1"}"#))
        #expect(rs[3].body == nil || rs[3].body?.isEmpty == true)
        #expect(rs.allSatisfy { $0.headers["Authorization"] == "Bearer jwt" })
    }

    @Test func createCall() async throws {
        server.enqueue(201, Self.joinJSON)
        server.enqueue(201, Self.joinJSON)
        let api = api()
        let c = try await api.createCall()
        #expect(c.call.callID == "call_9")
        #expect(c.call.direction == .userToAgent)
        #expect(c.call.isRinging && !c.call.isJoinable)
        #expect(c.join.identity == "device_dev_1")
        _ = try await api.createCall(reason: "quick question")

        let rs = server.takeRequests()
        #expect(rs.allSatisfy { $0.method == "POST" && $0.path == "/v1/calls" })
        #expect(rs[0].bodyString == "{}")
        #expect(try bodyObject(rs[1]) == Fixtures.object(#"{"reason":"quick question"}"#))
    }

    @Test func callLifecycle() async throws {
        server.enqueue(200, #"{"calls":[\#(Self.callJSON)]}"#)
        server.enqueue(200, Self.callJSON)
        server.enqueue(204)
        server.enqueue(200, Self.joinJSON)
        server.enqueue(200, Self.joinJSON)
        server.enqueue(200, Self.callJSON)
        server.enqueue(200, Self.callJSON)

        let api = api()
        #expect(try await api.listCalls(before: "call_z", limit: 10).calls.count == 1)
        #expect(try await api.call(id: "call_9").callID == "call_9")
        try await api.reportRinging(callID: "call_9")
        _ = try await api.acceptCall(id: "call_9")
        _ = try await api.joinCall(id: "call_9")
        _ = try await api.declineCall(id: "call_9")
        _ = try await api.endCall(id: "call_9")

        let rs = server.takeRequests()
        #expect(rs.map { "\($0.method) \($0.path)" } == [
            "GET /v1/calls", "GET /v1/calls/call_9", "POST /v1/calls/call_9/ringing", "POST /v1/calls/call_9/accept",
            "POST /v1/calls/call_9/join", "POST /v1/calls/call_9/decline", "POST /v1/calls/call_9/end",
        ])
        #expect(rs[0].query == ["before": "call_z", "limit": "10"])
    }

    @Test func eventsPage() async throws {
        server.enqueue(200, #"{"events":[{"type":"call.missed","id":"e","ts":1,"seq":43,"call_id":"c"}],"last_seq":50,"has_more":true,"next_after_seq":45}"#)
        let page = try await api().events(afterSeq: 42, limit: 100)
        #expect(page.events.first?.callID == "c")
        #expect(page.lastSeq == 50)
        let r = try #require(server.takeRequests().first)
        #expect(r.path == "/v1/events")
        #expect(r.query == ["after_seq": "42", "limit": "100"])
    }

    @Test func typedErrors() async throws {
        server.enqueue(503, #"{"error":{"code":"agent_offline","message":"The agent is not connected"}}"#)
        server.enqueue(409, #"{"error":{"code":"busy","message":"Another call is ringing or active"}}"#)
        server.enqueue(401, #"{"error":{"code":"unauthorized","message":"Device revoked"}}"#)
        server.enqueue(502, "<html>bad gateway</html>")

        let api = api()
        await #expect(throws: RelayAPIError.http(status: 503, code: "agent_offline", message: "The agent is not connected")) {
            try await api.createCall()
        }
        await #expect(throws: RelayAPIError.http(status: 409, code: "busy", message: "Another call is ringing or active")) {
            try await api.createCall()
        }
        do {
            _ = try await api.status()
            Issue.record("expected 401")
        } catch let e as RelayAPIError {
            #expect(e.isUnauthorized)
            #expect(e.code == "unauthorized")
        }
        await #expect(throws: RelayAPIError.http(status: 502, code: "http_502", message: "HTTP 502")) {
            try await api.status()
        }
    }

    @Test func webSocketRequest() throws {
        let r = try RelayAPI(baseURL: URL(string: "https://relay.example.com/")!, token: "jwt").webSocketRequest(afterSeq: 42)
        #expect(r.url?.absoluteString == "wss://relay.example.com/v1/ws?after_seq=42")
        #expect(r.value(forHTTPHeaderField: "Authorization") == "Bearer jwt")

        let lan = try RelayAPI(baseURL: URL(string: "http://192.168.1.10:8080")!, token: "jwt").webSocketRequest(afterSeq: 0)
        #expect(lan.url?.absoluteString == "ws://192.168.1.10:8080/v1/ws?after_seq=0")
    }

    @Test func baseURLWithPathPrefix() async throws {
        server.enqueue(200, #"{"relay_id":"rly_1","version":"0.1.0","agent_name":"Claude","agent_online":true,"push_provider":"apns"}"#)
        let api = RelayAPI(baseURL: server.baseURL.appendingPathComponent("relay/"), token: "jwt", session: server.session)
        #expect(try await api.status().activeCall == nil)
        #expect(server.takeRequests().first?.path == "/relay/v1/status")
    }
}
