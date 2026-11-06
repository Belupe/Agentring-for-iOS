# Agentring for iOS

[Leer en español](README.es.md)

Your AI agent sends you messages and calls your iPhone when it needs you. Calls ring through the
iPhone call screen (CallKit), also when the phone is locked, and you talk to the agent by voice.
A watchdog on your server notices real outages, decides whether they are worth waking you up for,
calls you, and can repair them.

This is a public port of [agentring](https://github.com/mutonby/agentring) by mutonby, which only
supports Android. Original work © mutonby, Apache License 2.0 (see `LICENSE` and `NOTICE`; the
upstream commit it starts from is in `UPSTREAM_COMMIT`).

## What's different from upstream

Upstream gives an agent a way to call an Android phone through Firebase, with cloud voice
providers. This port keeps the idea and changes almost everything around it.

**iPhone instead of Android.** A native iOS app with CallKit and PushKit, and a relay that speaks
Apple Push Notification service (APNs) instead of Firebase. Every push is signed per phone, so the
app only acts on its own relay.

**Everything runs on your server.** No voice provider, no per-minute bill, no audio leaving your
network. The voice AI on calls is built from small local models that run on a CPU, even an old one
without AVX:

| Piece | Model | Why |
|---|---|---|
| Language model | [LFM2.5-350M](https://huggingface.co/LiquidAI/LFM2.5-350M-GGUF) (Q4_0) on llama-server | Fast enough to answer in a phone call on a CPU, and it unloads after 15 minutes idle |
| Speech to text | Kroko streaming Zipformer (sherpa-onnx), Whisper as an alternative | Kroko transcribes while you speak, so the AI can answer as soon as you stop |
| Text to speech | Piper | Natural voice, runs in real time on a CPU |
| Voice activity | Silero VAD | Knows when you finished talking and lets you interrupt the AI |

English and Spanish models are picked by `LANGUAGE` (see [`daemon/README.md`](daemon/README.md)).

**A watchdog (the vigía).** It watches Docker, systemd, disks, the internet link and webhooks from
Uptime Kuma or Grafana. It tells a crash from a service you stopped on purpose, groups failures
that share a root cause, waits a moment to rule out a blip, and only then alerts you: by call,
by message in the app, or by email.

**A calendar that decides when you can be called.** You mark your week in a small web app: work,
sleep, a trip. The watchdog reads it before calling. It also learns at which hours you actually
pick up and stops calling at hours you never answer. Outside an emergency you get a message and an
email instead of a ringing phone.

**Priorities per service.** Each service is P1, P2 or P3, set in the `tiers` list of
`cerebro/rules.json`:

| Tier | What happens |
|---|---|
| P1 | Urgent call, whatever the statistics say. Only a "do not disturb" block turns it into a message and an email. |
| P2 | A call only when your calendar is in a normal block and you usually answer at that hour. Otherwise a message and an email. |
| P3 | Nothing at the time. It goes into the daily digest. |

An incident takes the highest tier of everything it takes down. Details in
[`docs/cerebro.md`](docs/cerebro.md).

**A knowledge graph of your infrastructure (the cerebro).** A collector reads Docker, systemd,
ports, databases, tunnels and DNS and builds a graph of what runs where and what depends on what.
It is stored in a local SQLite file, or in an mcp-memory server so other agents can use it too.

**Repairs with Claude, and why the graph matters.** Claude is the only paid piece, and it is
optional. When you ask the watchdog to fix something, Claude gets the incident and a limited set of
tools (read logs, restart a container, edit one config value) behind a root helper that refuses
anything outside the affected service. Risky actions wait for your signature on the phone.
Every turn costs tokens, so Claude starts from the graph instead of exploring the server: when it
looks at a project, it already knows its tunnel, its database and its web app, and it can search
the graph for more. When it finishes, it writes a summary of the incident back into the graph for
the next repair.

## How it fits together

```
agent computer                    your server                          iPhone
agentring daemon  ── HTTPS/WS ──>  relay (Node) ── APNs ──────────────>  Agentring app
local voice AI                     │  LiveKit (call audio) <── WebRTC ──┤
                                   │  TURN (UDP, optional TLS) <────────┘ outside the LAN
                                   ├─ vigía: watchdog, calendar, repairs ── Claude API (optional)
                                   └─ cerebro: knowledge graph
```

The app reaches the relay over HTTPS, so the relay needs a public URL (a Cloudflare tunnel works
well). Push, WebSocket and call details: [`docs/ios-port.md`](docs/ios-port.md).

## Choose what you run

Every part can be switched on or off in `.env` with `true` or `false`:

| Switch | Default | Needs |
|---|---|---|
| `VIGIA_ENABLED` | true | |
| `VIGIA_REPAIR_ENABLED` | false | `ANTHROPIC_API_KEY_FILE`: a file with your Anthropic API key |
| `VIGIA_EMAIL_ENABLED` | false | `SMTP2GO_API_KEY_FILE`, `VIGIA_EMAIL_TO`, `VIGIA_EMAIL_FROM` |
| `VIGIA_CALLS_ENABLED` | true | |
| `VIGIA_CALENDAR_ENABLED` | true | |
| `CEREBRO_ENABLED` | true | mcp-memory, or nothing for the local SQLite store |
| `VOICE_AI_ENABLED` | true | The local models, downloaded by `deploy/native/ai-build.sh` |
| `TURN_TLS_ENABLED` | false | `TURN_DOMAIN`, `ACME_EMAIL` |

Without a Claude key you still get alerts, calls, messages and the calendar. Domains, IPs, ports
and language are all set in `.env` too: start from [`.env.example`](.env.example).

## Language

English by default. Set `LANGUAGE=es` in `.env` for Spanish messages, emails, calls, repair reports
and web UI. The iOS app follows the phone's language.

## Requirements

- A paid Apple Developer Program membership. Push notifications, VoIP push and App Groups do not
  work with a free account.
- An iPhone with iOS 17 or later. The simulator cannot receive VoIP pushes or ring through CallKit.
- A Mac with Xcode 16 or later.
- A Linux server (Ubuntu) with Node 22.13 or later for the relay and the watchdog, reachable over
  HTTPS from the phone.
- The `agentring` daemon (`daemon/`) on the computer where your agent runs.

## Setup

### 1. Server

Copy `.env.example` to `.env`, fill it in, upload it and run the installer. Step by step, with the
ports to open and the TURN setup: [`docs/deploy-native.md`](docs/deploy-native.md).

### 2. APNs key

Create an APNs auth key (`.p8`) in your Apple Developer account and set `APNS_KEY_FILE`,
`APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_BUNDLE_ID`: [`docs/apns-setup.md`](docs/apns-setup.md).
Without it the relay still works, but the phone only gets events while the app is open.

### 3. Build the app yourself

There is no App Store build. APNs keys belong to one Apple team, and the relay's key must match
the app's bundle id, so everyone builds the app with their own team:

```sh
cp app-ios/Config/Local.xcconfig.example app-ios/Config/Local.xcconfig
```

```
DEVELOPMENT_TEAM = ABCDE12345            // your team id (developer.apple.com > Membership)
AGENTRING_BUNDLE_ID = com.example.agentring
```

The relay's `APNS_BUNDLE_ID` must be the same bundle id. `Local.xcconfig` is git-ignored.

With the team set, Xcode's automatic signing usually registers everything on the first device
build. If it cannot, create these at developer.apple.com > Certificates, Identifiers & Profiles:

1. App ID `<bundle id>` with Push Notifications, App Groups and Keychain Sharing.
2. App ID `<bundle id>.NotificationService` with App Groups and Keychain Sharing.
3. App Group `group.<bundle id>`, assigned to both App IDs.

No separate VoIP certificate is needed: the `.p8` key covers `<bundle id>.voip`.

```sh
open app-ios/Agentring.xcodeproj
```

Pick the `Agentring` scheme and your iPhone, then Run. A Debug build registers with the APNs
sandbox; an Archive (Release, TestFlight) with production. After switching between them, unpair
and pair again. More in [`app-ios/README.md`](app-ios/README.md).

### 4. Pair and test

On the agent's computer:

```sh
agentring init --relay https://relay.example.com --api-key <api key from the relay>
agentring pair        # shows a QR code; scan it in the app, or paste the code it prints
agentring serve --ai
```

```sh
agentring msg "hello"     # a notification with a reply field
agentring call "test"     # the phone rings, also when locked
```

If a push does not arrive, Settings in the app shows the relay, the socket state, the push tokens
and the APNs environment.

## Limitations

- iOS has no Do Not Disturb bypass for VoIP calls. A Focus mode silences calls unless you add
  Agentring to the Focus's allowed apps.
- Background pushes (`call.end`, `call.missed`, `call.accept`) are best effort on iOS.
- A phone paired from a Debug build gets sandbox pushes; a Release build needs to pair again.
- The relay only speaks to iPhones. The upstream Android app does not work with it.
- The calendar works in one time zone, `VIGIA_TIMEZONE`, for everyone who uses it.
- VoIP ringing, CallKit and call audio have to be tested on a real iPhone.

## Development

```sh
cd relay && npm ci && npm run typecheck && npm test
cd vigia && npm ci && npm run typecheck && npm test
cd daemon && python3 -m venv .venv && .venv/bin/pip install -e . pytest && .venv/bin/pytest -q
python3 -m pytest -q deploy/native/tests
cd app-ios/AgentringKit && swift test
xcodebuild -project app-ios/Agentring.xcodeproj -scheme Agentring \
  -destination 'platform=iOS Simulator,name=iPhone 17' build
```

UI tests (`AgentringUITests`) drive the app in the simulator against a local relay. Start the
relay with `HOST=127.0.0.1 PORT=8080 AGENTRING_PUBLIC_URL=http://127.0.0.1:8080
AGENTRING_INSECURE_DEV=1 AGENTRING_DATA_DIR=<temp dir> node relay/dist/main.js`, then:

```sh
TEST_RUNNER_AGENTRING_RELAY_URL=http://127.0.0.1:8080 \
TEST_RUNNER_AGENTRING_API_KEY=$(cat <temp dir>/api_key) \
TEST_RUNNER_SCREENSHOT_DIR=$PWD/docs/screenshots TEST_RUNNER_SCREENSHOT_SET=light \
xcodebuild -project app-ios/Agentring.xcodeproj -scheme Agentring \
  -destination 'platform=iOS Simulator,name=iPhone 17' test
```

## Screenshots

From the simulator UI tests. More in [`docs/screenshots/`](docs/screenshots/).

| Home | Messages | Settings |
|---|---|---|
| <img src="docs/screenshots/light/08-home-online.png" width="240" alt="Home with the relay connected and the agent online"> | <img src="docs/screenshots/light/11-messages-replied.png" width="240" alt="Messages thread with the agent's message and a reply"> | <img src="docs/screenshots/light/14-settings.png" width="240" alt="Settings with relay, device and diagnostics"> |

App Store style screenshots in English and Spanish are in
[`docs/appstore-screenshots/`](docs/appstore-screenshots/). The `AppStoreScreenshots` UI test makes
them when `TEST_RUNNER_APPSTORE_LANG` is `en` or `es`; the relay needs
`AGENTRING_AGENT_NAME=homelab` and an empty data directory.

## License

Apache License 2.0, like upstream. See `LICENSE` and `NOTICE`.
