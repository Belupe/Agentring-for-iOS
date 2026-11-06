# Agentring for iOS app

The iPhone app for an agentring relay: messages from your agent with inline replies, and calls that
ring like a phone call (CallKit + PushKit), with voice over LiveKit. Port contract and module layout:
[`../docs/ios-port.md`](../docs/ios-port.md). Design direction: [`../DESIGN.md`](../DESIGN.md).

## Requirements

- Xcode 16 or newer (the project uses folder-synchronized groups; built and tested with Xcode 27.1).
- iOS 17 or newer on the device.
- An Apple Developer account. Push and VoIP need a paid team: free accounts cannot use the
  Push Notifications capability.

## Open and build

```sh
open app-ios/Agentring.xcodeproj
```

Pick the `Agentring` scheme. Xcode resolves the two packages on first open: the local
`AgentringKit` and `livekit/client-sdk-swift`, pinned to exactly 2.17.0 (the only third-party code).

Command-line build for the simulator, without signing:

```sh
xcodebuild -project app-ios/Agentring.xcodeproj -scheme Agentring \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

Files you add under `Agentring/` or `NotificationService/` join their target automatically; there
is no project generator. Three files under `Agentring/Data/` (`SharedConfig`, `SecretStore`,
`PairingStore`) are also compiled into the extension, which reads the pairing from them.

AgentringKit has its own tests, runnable on macOS:

```sh
cd app-ios/AgentringKit && swift test
```

## Your team and bundle id: `Config/Local.xcconfig`

APNs credentials belong to one Apple team, so every self-hoster builds the app with their own team
and bundle id and gives the relay their `.p8` key (see [`../docs/apns-setup.md`](../docs/apns-setup.md)).

```sh
cp app-ios/Config/Local.xcconfig.example app-ios/Config/Local.xcconfig
```

Then edit it:

| Setting | Meaning |
|---|---|
| `DEVELOPMENT_TEAM` | your team id (Xcode > Settings > Accounts, or developer.apple.com > Membership) |
| `AGENTRING_BUNDLE_ID` | a bundle id you own; default `dev.agentring.ios` |

`Local.xcconfig` is git-ignored and included by `Config/Base.xcconfig` if it exists. Everything else
derives from the bundle id:

| What | Value |
|---|---|
| App | `$(AGENTRING_BUNDLE_ID)` |
| Notification Service Extension | `$(AGENTRING_BUNDLE_ID).NotificationService` |
| App Group | `group.$(AGENTRING_BUNDLE_ID)` |
| Shared keychain group | `$(AppIdentifierPrefix)$(AGENTRING_BUNDLE_ID).shared` |
| Relay `APNS_BUNDLE_ID` | the same `$(AGENTRING_BUNDLE_ID)` (VoIP topic `<bundle>.voip`) |

## Signing

Signing is automatic. With `DEVELOPMENT_TEAM` set, Xcode registers both bundle ids and creates the
App Group the first time you build for a device. If it cannot (for example the App Group id is
taken), create the identifiers by hand at developer.apple.com > Identifiers:

1. App ID `$(AGENTRING_BUNDLE_ID)` with Push Notifications, App Groups and Keychain Sharing.
2. App ID `$(AGENTRING_BUNDLE_ID).NotificationService` with App Groups and Keychain Sharing.
3. App Group `group.$(AGENTRING_BUNDLE_ID)`, assigned to both.

The build configuration picks the APNs environment:

| Configuration | `aps-environment` | `APNS_ENV` in Info.plist, sent to the relay as `apns_env` |
|---|---|---|
| Debug (Run from Xcode) | `development` | `sandbox` |
| Release (Archive, TestFlight) | `production` | `production` |

A phone paired from a Debug build gets sandbox pushes; after installing a Release build, unpair and
pair again so the relay switches it to production.

Without a team (simulator, `CODE_SIGNING_ALLOWED=NO`), the app runs but cannot receive pushes, and
the Keychain falls back to the app's default group.

## Try it

1. On the computer that runs the agent: `agentring pair`. Scan the QR code from the app, or paste
   the code it prints.
2. `agentring msg "hello"` shows a notification with a reply field.
3. `agentring call "test"` rings the phone, also when locked.

The Settings screen shows the relay, the device id, the socket state, the last event seq, which
push tokens the phone has and the APNs environment, which is usually enough to see why a push does
not arrive.

## Urgent calls and Focus

iOS has no Do Not Disturb bypass for VoIP calls. An urgent call says "Urgent" on the call screen,
but a Focus mode still silences it unless the app is allowed: Settings > Focus > pick a Focus >
Apps > Add agentring. Repeat for every Focus you use (Sleep, Do Not Disturb, Work...).

## Layout

| Path | What |
|---|---|
| `Agentring/App/` | app entry, AppDelegate (push registration, notification actions), AppModel (routing) |
| `Agentring/Data/` | Keychain, pairing, APNs tokens, SwiftData message store with outbox, EventSync |
| `Agentring/Features/` | onboarding, pairing (QR scanner and paste), Home, Messages, Settings |
| `Agentring/Calls/` | PushKit, CallKit, LiveKit voice and the call screen |
| `Agentring/Design/` | colour tokens and shared components |
| `Agentring/Resources/` | assets, Info.plist, entitlements, string catalogs (English and Spanish) |
| `NotificationService/` | verifies message pushes and swaps the placeholder for the real text |
| `AgentringKit/` | protocol models, push verifier, REST and WebSocket clients (Swift package) |

agentring for iOS is an independent port of [mutonby/agentring](https://github.com/mutonby/agentring)
(Apache-2.0).
