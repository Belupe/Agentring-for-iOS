# APNs setup (iOS push)

The relay wakes the iPhone through the Apple Push Notification service (APNs). It sends three kinds
of push (see `docs/ios-port.md`):

- VoIP pushes, which ring incoming calls;
- alert pushes, which show messages;
- background pushes, which update call state.

The relay authenticates to APNs with a token signing key (`.p8`) from your Apple Developer account.
Without it the relay still works, but the iPhone only receives events while the app is open.

APNs credentials belong to an Apple team. The key must come from the same team that signs your build
of the app, and `APNS_BUNDLE_ID` must be that build's bundle id.

## What you need

- A paid Apple Developer Program membership.
- The bundle id you build the app with: `AGENTRING_BUNDLE_ID` in `app-ios/Config/Local.xcconfig`
  (copied from `Local.xcconfig.example`). Its App ID needs the Push Notifications capability.
  Xcode's automatic signing adds it from the project's entitlements.

You don't need a separate VoIP certificate. One token signing key covers every topic of the team,
including the VoIP topic `<bundle id>.voip` that the relay uses for calls.

## 1. Create the key

1. Go to <https://developer.apple.com/account> and open **Certificates, Identifiers & Profiles**,
   then **Keys**.
2. Click **+**, name the key (for example `agentring relay`) and tick
   **Apple Push Notifications service (APNs)**.
3. If the portal asks you to configure the key, choose the **Sandbox & Production** environment, so
   one key serves Debug and release builds, and the team scope (all topics).
4. Click **Continue**, **Register** and **Download**. You get `AuthKey_<KEY_ID>.p8`. Apple only lets
   you download it **once**: keep a copy somewhere safe.

## 2. Note the Key ID and Team ID

- **Key ID**: the 10 characters shown on the key's page and in the file name
  (`AuthKey_ABC123DEFG.p8` gives `ABC123DEFG`).
- **Team ID**: 10 characters, shown under **Membership details** on the account page and in the
  top right corner of the portal.

The relay refuses to start if either is not 10 uppercase letters or digits.

## 3. Give the key to the relay

The relay reads four variables from `.env`. Set all four or none: with only some of them, the relay
stops at start with an error naming the missing ones.

| Variable | Value |
|---|---|
| `APNS_KEY_FILE` | path to the `.p8` as the relay sees it |
| `APNS_KEY_ID` | Key ID from step 2 |
| `APNS_TEAM_ID` | Team ID from step 2 |
| `APNS_BUNDLE_ID` | the app's bundle id, without `.voip` |

`APNS_API_BASE` exists only for tests (it sends every push to a local HTTP/2 server). Don't set it.

For the native deployment ([deploy-native.md](deploy-native.md)), copy the key into `data/secrets/`,
owned by `agentring` with mode 0400:

```sh
scp AuthKey_ABC123DEFG.p8 admin@192.168.1.10:/tmp/
ssh admin@192.168.1.10 'sudo install -m 0400 -o agentring -g agentring /tmp/AuthKey_ABC123DEFG.p8 \
  /home/agentring/agentring-ios/data/secrets/ && rm /tmp/AuthKey_ABC123DEFG.p8'
```

Then fill in the `APNS_*` lines of your local `.env`:

```sh
APNS_KEY_FILE=/home/agentring/agentring-ios/data/secrets/AuthKey_ABC123DEFG.p8
APNS_KEY_ID=ABC123DEFG
APNS_TEAM_ID=TEAM123456
APNS_BUNDLE_ID=com.example.agentring
```

Upload it with `deploy/native/push-env.sh` and restart the relay, which only reads `.env` at start:
`sudo systemctl restart agentring-relay`. The `.p8` is the only secret; the three ids are not.

## 4. Check that it works

- `GET /v1/status` with the agent's API key returns `push_provider` equal to `apns`.
- The start-up log no longer warns "Push (APNs) is not configured".
- Pair the iPhone and send a message from the agent. Each push logs `push sent` (debug level) or
  `push failed` with the APNs status and reason.

## Sandbox and production

APNs has two environments, with different device tokens:

| Build | Environment | Host |
|---|---|---|
| Debug, run from Xcode | `sandbox` | `api.sandbox.push.apple.com` |
| TestFlight, App Store, Ad Hoc | `production` | `api.push.apple.com` |

The app reports its environment (`apns_env`) when it pairs and whenever it sends new tokens. The
relay picks the host per device, so iPhones with Debug and release builds can share one relay. A key
created for **Sandbox & Production** works for both. A key limited to one fails for devices on the
other.

A token sent to the wrong environment gets `BadDeviceToken`. The relay then deletes that token, and
the device sends a new one the next time the app registers for push.

## Common errors

| APNs reason in the log | Usual cause |
|---|---|
| `InvalidProviderToken` | wrong `APNS_KEY_ID` or `APNS_TEAM_ID`, a revoked key, or a key from another team |
| `ExpiredProviderToken` | the server clock is off; the relay signs a new token on the next push |
| `DeviceTokenNotForTopic`, `TopicDisallowed` | `APNS_BUNDLE_ID` does not match the bundle id of the build on the phone |
| `BadDeviceToken` | a sandbox token sent to production or the other way round (see above) |
| `410 Unregistered` | the app was deleted or push was turned off; the token is deleted |

## Security

The `.p8` can send push to every app of your team. Keep it out of git (the repository ignores
`*.p8`) and readable only by the relay. If it leaks, revoke it under **Keys** in the portal, create a
new one and update `APNS_KEY_FILE` and `APNS_KEY_ID`.
