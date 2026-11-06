# agentring for iOS: port design and contract

This repository is an independent iOS port of [mutonby/agentring](https://github.com/mutonby/agentring)
(Apache-2.0, upstream commit in `UPSTREAM_COMMIT`). It contains:

| Path | What |
|---|---|
| `relay/` | the upstream relay, with APNs (VoIP + alert + background) as its only push provider |
| `protocol/` | the upstream contract, reduced to `platform: ios` |
| `deploy/` | upstream compose files, plus the APNs secrets mount |
| `app-ios/` | the new iOS app (SwiftUI, CallKit, PushKit, LiveKit) |

Only iPhones are supported: Android and FCM (Firebase) were removed from the relay and the contract.
The agent side is unchanged: the upstream `agentring` daemon (Python) talks to this relay as is.

## Why the relay changes

Upstream Android wakes on a signed FCM data message. iOS has no equivalent that rings a locked phone:

1. **Ringing needs PushKit (VoIP push over APNs).** Since iOS 13 every VoIP push must be reported
   to CallKit (`reportNewIncomingCall`) before the push handler returns, or iOS kills the app and
   eventually stops delivering VoIP pushes. So **only `call.invite` (agent → user) goes as VoIP**.
   If its signature fails, the app still reports a call and ends it immediately with `.failed`.
2. **Messages go as alert pushes** with `mutable-content: 1`. The visible text in the APNs payload
   is a fixed placeholder; a Notification Service Extension (NSE) verifies the HMAC and only then
   replaces it with the real text. A push that does not verify never shows attacker text.
3. **`call.end`, `call.missed`, `call.accept`** go as background pushes (`content-available`,
   priority 5). They are best-effort on iOS, so the app does not depend on them: while a call rings
   the app is running (CallKit woke it), keeps the WebSocket open and polls `GET /v1/calls/{id}`
   every 2 s. `call.accept` (someone joined) makes the app post a local "Join" notification after
   checking the call.
4. **APNs credentials are per Apple team.** One prebuilt binary cannot serve everyone. Each
   self-hoster builds the app with their own team and bundle id and gives the relay their `.p8` key.

## Protocol changes from upstream

- `platform` enum: `[ios]` in `PairRequest` and `Device`.
- `PairRequest` drops `fcm_token` and gains optional `apns_token`, `voip_token` (hex strings,
  ≤ 200 chars) and `apns_env` (`sandbox` | `production`, default `production`).
- `PairResponse` has no `push_config` (it carried the Firebase client config); `POST /v1/device/fcm` is gone.
- New `POST /v1/device/apns` (device auth), body `{ apns_token?, voip_token?, apns_env }`, at least
  one token required; 204. Sent whenever PushKit or UNUserNotificationCenter hand the app a new token,
  and on every foreground, because the relay clears tokens APNs rejects without telling the phone.
- New `DELETE /v1/device` (device auth), 204: the phone revokes itself when it unpairs.
- A token belongs to one app install: `/v1/pair` and `/v1/device/apns` clear it from any other row.
- `Device.has_push_token` = the device has a VoIP token.
- DB: `devices` gains nullable `apns_token`, `voip_token`, `apns_env`; a later migration deletes
  any non-iOS devices and drops `fcm_token`.

## APNs payloads

Common signed part, top-level keys (the same map upstream sends as FCM `data`):
`{"v":"1","relay_id":"rly_…","event":"<event json>","sig":"<base64url HMAC-SHA256(push_secret, event)>"}`

| Event | apns-push-type | topic | priority | expiration | aps |
|---|---|---|---|---|---|
| `call.invite` agent_to_user | `voip` | `<bundle>.voip` | 10 | `expires_at` | `{}` |
| `msg.new` from agent | `alert` | `<bundle>` | 10 | +28 days | `alert{title:"agentring", body:"New message"}`, `mutable-content:1`, `sound:"default"`, `thread-id:"messages"`, `category:"MSG_REPLY"` |
| `call.end` / `call.missed` agent call | `background` | `<bundle>` | 5 | +30 s | `content-available:1` |
| `call.accept` by user, agent call, not to the joiner | `background` | `<bundle>` | 5 | +1 h | `content-available:1` |

`apns-collapse-id` is not used. Long `msg.new` text is cut with `truncated: true` so the event fits
`MAX_ENCODED_EVENT_BYTES` as sent, once escaped as a string in the JSON body.
Responses `410`, or `400` with reason `BadDeviceToken` / `DeviceTokenNotForTopic`, clear that token.
Targeted calls only reach their phones, and `call.accept` is not pushed to the phone that joined.

Relay env: `APNS_KEY_FILE` (path to the `.p8`), `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`,
optional `APNS_API_BASE` (tests). Host per device: `api.sandbox.push.apple.com` for `sandbox`,
`api.push.apple.com` for `production`. Provider JWT ES256 (`jose`, already a dependency), cached
and refreshed every 40 min. Node's built-in `http2`, one session per host. No new dependencies.

## iOS app

- iOS 17+, Swift 6 language mode where practical, SwiftUI, no third-party code besides
  `livekit/client-sdk-swift` (exact pinned version, a release at least 2 weeks old).
- `app-ios/Agentring.xcodeproj` is checked in and uses folder-synchronized groups, so there is no
  project generator. `app-ios/Config/Local.xcconfig` (git-ignored, from `Local.xcconfig.example`) sets
  `DEVELOPMENT_TEAM` and `AGENTRING_BUNDLE_ID` (default `dev.agentring.ios`).
- Targets: `Agentring` (app), `NotificationService` (NSE), local package `AgentringKit`.
- Capabilities: Push Notifications (`aps-environment`), Background Modes `voip`, `audio`,
  `remote-notification`; App Group `group.$(AGENTRING_BUNDLE_ID)`; Keychain group
  `$(AppIdentifierPrefix)$(AGENTRING_BUNDLE_ID).shared` (the NSE reads `push_secret` from it).
- Info.plist: `NSMicrophoneUsageDescription`, `NSCameraUsageDescription` (QR), `NSLocalNetworkUsageDescription`
  (LAN relays), ATS: allow arbitrary loads in local networking only (`NSAllowsLocalNetworking`);
  `RelayURLPolicy` enforces https outside private hosts, like upstream.
- Languages: English (base) and Spanish, String Catalog `Localizable.xcstrings`.

### Module layout and ownership

```
app-ios/
  Agentring.xcodeproj  Config/             project + build settings
  AgentringKit/                            Swift package, platform-independent, `swift test` on macOS
    Sources/AgentringKit/
      Protocol.swift      Event enum (flat JSON, `type` discriminator, unknown types preserved), Call, Message, Device, Status, JoinInfo, PairRequest/Response, ApiError
      PushVerifier.swift  verify(payload: [String: Any] or [AnyHashable: Any], pushSecret:, relayId:) -> Event?  (CryptoKit HMAC, constant-time)
      RelayAPI.swift      actor RelayAPI(baseURL:, token:) async REST client for every device endpoint
      RelaySocket.swift   WebSocket event stream with after_seq resume, ping, backoff, AsyncStream<SocketEvent>
      RelayURLPolicy.swift, QRPayload.swift
    Tests/AgentringKitTests/  round-trips every file in ../../protocol/examples, signature vector
  Agentring/
    App/        AgentringApp, AppDelegate (push registration), AppModel (root @Observable state, routing)
    Data/       SecretStore (Keychain, shared group), PairingStore, MessageStore (SwiftData), EventSync (socket ↔ stores, presence, de-dup by event id)
    Design/     Theme tokens and shared components (see DESIGN.md)
    Features/   Onboarding/, Pairing/ (QR scanner + paste), Home/, Messages/, Settings/
    Calls/      PushKitRegistry, CallController (CXProvider/CXCallController), VoiceSession (LiveKit), CallCoordinator, CallScreen + views
    Resources/  Assets.xcassets (AppIcon, colours), Localizable.xcstrings, Info.plist, entitlements
  NotificationService/   NSE: verify, replace placeholder, MSG_REPLY category
```

### Interfaces shared across modules (the agents code against these names)

```swift
// Data/PairingStore.swift
struct Pairing: Codable, Sendable { let relayURL: URL; let relayID: String; let deviceID: String
  let deviceJWT: String; let pushSecret: String; let agentName: String }
@MainActor @Observable final class PairingStore { static let shared: PairingStore
  var current: Pairing? ; func save(_ p: Pairing) throws ; func clear() }
// pushSecret and deviceJWT live in the shared Keychain group; NSE reads them via SecretStore.

// Data/EventSync.swift
@MainActor @Observable final class EventSync { static let shared: EventSync
  var connected: Bool; var agentOnline: Bool
  func start(); func stop()
  func events() -> AsyncStream<Event>   // every live/replayed event, de-duplicated, for any subscriber
  func ingest(_ e: Event)               // events that arrived by push
}

// Calls/CallCoordinator.swift
@MainActor @Observable final class CallCoordinator { static let shared: CallCoordinator
  enum Phase { case idle, incoming(callID: String), outgoing(callID: String), connecting(callID: String), active(callID: String), ended(reason: String) }
  var phase: Phase; var isMuted: Bool; var isSpeaker: Bool
  var joinableCallID: String?           // another phone is on a call this phone can join
  func startOutgoingCall(reason: String?) async   // "Call agent"
  func join(callID: String) async
  func hangUp(); func setMuted(_ on: Bool); func setSpeaker(_ on: Bool)
  func handleVoIPPush(_ payload: [AnyHashable: Any], completion: @escaping () -> Void)  // PushKit entry
  func handle(_ e: Event)               // events from EventSync and background pushes
}
```

`AppModel` owns routing: not paired → onboarding; paired → Home. A non-idle `CallCoordinator.phase`
presents `CallScreen` full screen.

### Behaviour parity with upstream

- Pairing: QR (`{"v":1,"relay_url","pairing_token"}`) or pasted payload → `POST /v1/pair` with
  `platform: "ios"`, tokens if already known, `apns_env` from the build (`sandbox` for Debug).
- Messages: thread, send with `client_msg_id`, `POST /v1/messages/{id}/read` when shown, inline reply
  from the notification (`MSG_REPLY` text input action, which asks to unlock the phone because the
  reply reaches an agent that may act on infrastructure), truncated pushes fetch `GET /v1/messages/{id}`.
- Incoming call: VoIP push → verify → `expires_at` passed? report + end → else report to CallKit with
  the agent name and the reason → `POST /v1/calls/{id}/ringing` → answer → `POST /accept` → LiveKit
  connect. Decline → `POST /decline`. End → `POST /end`. Remote end/missed → `reportCall(endedAt:)`.
- Outgoing ("Call agent"): enabled while socket connected and agent online; `CXStartCallAction`,
  `POST /v1/calls` → join at once, "Calling…" until `call.accept` / agent participant / polled
  `active`; 75 s give-up; `503 agent_offline`, `503 calls_unavailable`, `409 busy` shown on Home.
- Join: `call.accept` of another phone, `active_call` in `GET /v1/status` on foreground → banner on Home.
- Audio: CallKit owns the audio session; LiveKit's automatic AVAudioSession configuration is turned
  off and audio is enabled from `provider(_:didActivate:)`. If that has not happened 5 s after joining
  the room, the call screen shows "No audio"; the call stays up and the user decides.
- Launch before first unlock: `protectedDataDidBecomeAvailable` reloads the pairing, the seq and the
  onboarding flag and reopens the message store in place, so an ongoing call is not disturbed.
- Urgent priority: iOS has no DnD bypass for VoIP; the reason line says "Urgent" and the README explains
  how to allow the app through Focus.

## Implementation notes (relay)

Details the contract above leaves open, as implemented in `relay/`:

- `/v1/pair` returns 400 `invalid_request` for any `platform` other than `ios`; unknown body
  fields (such as an old client's `fcm_token`) are stripped by Fastify's validator, not rejected.
- APNs tokens are stored lowercased. `/v1/device/apns` keeps a token that is omitted and sets
  `apns_env` for both. Revoking a device clears both tokens.
- `GET /v1/status` `push_provider` is `apns` when APNs is configured, `none` otherwise.
- A push gets one retry: on a new HTTP/2 session if the connection drops before APNs answers, and
  after a 5xx or `ExpiredProviderToken`. A request timeout (10 s) drops the session; only VoIP pushes
  are repeated then, because a timed-out push may have been delivered and only the app de-duplicates
  calls, by `call_id`. Idle sessions get an HTTP/2 PING every 60 s and TCP keepalive; a ping with no
  answer in 10 s drops the session.
- Example payloads with headers: `protocol/examples/push/apns-*.json` (a relay test keeps them in
  sync with the dispatcher). Key setup: `docs/apns-setup.md`.
