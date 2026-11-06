import Foundation
import Testing
@testable import AgentringKit

@Suite struct ProtocolTests {
    @Test func everyEventFixtureRoundTrips() throws {
        let files = try Fixtures.eventFiles()
        #expect(files.count >= 10)
        for file in files {
            let data = try Data(contentsOf: file)
            let event = try Event.parse(data)
            if case .unknown = event { Issue.record("\(file.lastPathComponent) parsed as unknown") }
            let original = try #require(try Fixtures.object(data) as? NSDictionary)
            #expect(event.type == original["type"] as? String, "\(file.lastPathComponent)")
            #expect(event.id == original["id"] as? String, "\(file.lastPathComponent)")
            #expect(event.seq == (original["seq"] as? NSNumber)?.int64Value, "\(file.lastPathComponent)")
            let reencoded = try Fixtures.object(try event.jsonData())
            #expect(reencoded == original, "\(file.lastPathComponent) did not round-trip")
            #expect(try Event.parse(try event.jsonData()) == event)
        }
    }

    @Test func fixtureFieldsDecode() throws {
        guard case .msgNew(let msg) = try Event.parse(try Fixtures.data("examples/events/msg.new.json")) else {
            Issue.record("msg.new"); return
        }
        #expect(msg.text == "Build finished ✅")
        #expect(msg.from == .agent)
        #expect(msg.message.createdAt == msg.ts)

        guard case .callInvite(let invite) = try Event.parse(try Fixtures.data("examples/events/call.invite.targeted.json")) else {
            Issue.record("call.invite"); return
        }
        #expect(invite.priority == .normal)
        #expect(invite.direction == .agentToUser)
        #expect(invite.expiresAt == 1761200030000)
        #expect(invite.deviceIDs == ["dev_01JB0000000000000000000005"])

        guard case .wsHello(let hello) = try Event.parse(try Fixtures.data("examples/events/ws.hello.json")) else {
            Issue.record("ws.hello"); return
        }
        #expect(hello.lastSeq == 47)
        #expect(hello.seq == nil)
    }

    @Test func unknownEventKeepsRawJSON() throws {
        let json = #"{"type":"future.thing","id":"evt_1","ts":5,"seq":9,"x":{"y":[1,2.5,null,true]}}"#
        let event = try Event.parse(json)
        guard case .unknown(let unknown) = event else { Issue.record("expected unknown"); return }
        #expect(unknown.type == "future.thing")
        #expect(event.seq == 9)
        #expect(event.ts == 5)
        #expect(event.id == "evt_1")
        #expect(try Fixtures.object(try event.jsonData()) == Fixtures.object(json))
    }

    @Test func unknownEnumValuesAreKept() throws {
        let event = try Event.parse(#"{"type":"call.end","id":"e","ts":1,"seq":2,"call_id":"c","by":"robot","reason":"meteor"}"#)
        guard case .callEnd(let end) = event else { Issue.record("call.end"); return }
        #expect(end.by.rawValue == "robot")
        #expect(end.reason.rawValue == "meteor")
        #expect(event.callID == "c")
    }

    @Test func eventWithoutTypeFails() {
        #expect(throws: (any Error).self) { try Event.parse(#"{"id":"e","ts":1}"#) }
    }

    @Test func pairRequestForIOS() throws {
        let req = PairRequest(pairingToken: "pt_x", deviceName: "iPhone", appVersion: "0.1.0",
                              apnsToken: "abcd", voipToken: "ef01", apnsEnv: .sandbox)
        let obj = try #require(try Fixtures.object(try ProtocolJSON.encoder().encode(req)) as? NSDictionary)
        #expect(obj == [
            "pairing_token": "pt_x", "device_name": "iPhone", "platform": "ios", "app_version": "0.1.0",
            "apns_token": "abcd", "voip_token": "ef01", "apns_env": "sandbox",
        ] as NSDictionary)

        let bare = try #require(try Fixtures.object(try ProtocolJSON.encoder().encode(
            PairRequest(pairingToken: "pt_x", deviceName: "iPhone"))) as? NSDictionary)
        #expect(bare["apns_token"] == nil, "nil tokens must be omitted")
        #expect(bare["voip_token"] == nil)
        #expect(bare["apns_env"] as? String == "production")
    }

    @Test func pairResponse() throws {
        let res = try ProtocolJSON.decoder().decode(PairResponse.self, from: Data(
            #"{"device_id":"dev_1","device_jwt":"jwt","push_secret":"c2VjcmV0","relay_id":"rly_1","agent_name":"Claude"}"#.utf8))
        #expect(res.deviceID == "dev_1")
        #expect(res.relayID == "rly_1")
        #expect(res.agentName == "Claude")
    }

    @Test func statusWithActiveCall() throws {
        let s = try ProtocolJSON.decoder().decode(Status.self, from: Data(#"""
            {"relay_id":"rly_1","version":"0.1.0","agent_name":"Claude","agent_online":true,"push_provider":"apns",
             "active_call":{"call_id":"call_1","direction":"agent_to_user","state":"active","priority":"normal",
             "agent_name":"Claude","created_at":1,"answered_at":2,"device_id":"dev_2"}}
            """#.utf8))
        let call = try #require(s.activeCall)
        #expect(call.isJoinable)
        #expect(call.answeredAt == 2)

        let idle = try ProtocolJSON.decoder().decode(Status.self, from: Data(
            #"{"relay_id":"rly_1","version":"0.1.0","agent_name":"Claude","agent_online":false,"push_provider":"none","active_call":null}"#.utf8))
        #expect(idle.activeCall == nil)
        #expect(!idle.agentOnline)
    }

    @Test func callWithJoinIgnoresExtraFields() throws {
        let j = try ProtocolJSON.decoder().decode(CallWithJoin.self, from: Data(#"""
            {"call":{"call_id":"call_1","direction":"agent_to_user","state":"active","priority":"urgent","agent_name":"Claude",
             "created_at":1,"answered_at":2,"device_id":"dev_1","extra":true},
             "join":{"livekit_url":"wss://r","livekit_token":"t","room":"call_1","identity":"device_dev_1","expires_at":3}}
            """#.utf8))
        #expect(j.call.state == .active)
        #expect(!j.call.isRinging)
        #expect(j.call.priority == .urgent)
        #expect(j.join.livekitURL == "wss://r")
        #expect(j.join.room == "call_1")

        let userCall = Call(callID: "c", direction: .userToAgent, state: .active, agentName: "Claude", createdAt: 1)
        #expect(!userCall.isJoinable)
        #expect(CallState.missed.isTerminal && !CallState.ringing.isTerminal)
    }

    @Test func apiErrorAndPages() throws {
        let err = try ProtocolJSON.decoder().decode(ApiError.self, from: Data(#"{"error":{"code":"busy","message":"Another call"}}"#.utf8))
        #expect(err.error.code == "busy")

        let page = try ProtocolJSON.decoder().decode(EventPage.self, from: Data(#"""
            {"events":[{"type":"msg.read","id":"e","ts":1,"seq":3,"msg_id":"m","by":"agent"},{"type":"x.y","id":"f","ts":2,"seq":4}],
             "last_seq":9,"has_more":true,"next_after_seq":4}
            """#.utf8))
        #expect(page.events.map(\.seq) == [3, 4])
        #expect(page.nextAfterSeq == 4)

        let msgs = try ProtocolJSON.decoder().decode(MessagePage.self, from: Data(
            #"{"messages":[{"msg_id":"m","from":"user","text":"hi","created_at":5,"client_msg_id":"c1","read_at":null}],"has_more":false}"#.utf8))
        #expect(msgs.messages.first?.clientMsgID == "c1")
        #expect(msgs.messages.first?.fromAgent == false)

        let device = try ProtocolJSON.decoder().decode(Device.self, from: Data(
            #"{"device_id":"dev_1","name":"iPhone","platform":"ios","created_at":1,"last_seen_at":null,"revoked_at":null,"has_push_token":true}"#.utf8))
        #expect(device.platform == .ios)
    }
}
