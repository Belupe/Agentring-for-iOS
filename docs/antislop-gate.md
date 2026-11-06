# antislop Delivery Gate: iOS app

Run on 2026-10-31 against the app in `app-ios/` (Debug build, iPhone 17 simulator, iOS 27.0,
Xcode 27.1). Direction comes from `DESIGN.md` ("Machine room") and `design/README.md`.

**Design Read:** an on-call utility app for people who run their own servers, in a rack-panel
"machine room" language, dial ENERGY 1 / RHYTHM 2 / MOTION 1.

## Click-through record (R-35)

The UI tests in `app-ios/AgentringUITests/AgentringUITests.swift` tap the real app against a local
relay (`relay/dist/main.js`, `127.0.0.1:8080`, APNs and LiveKit not configured). The test opens the
agent WebSocket itself, so the relay reports the agent online, and checks the relay with curl-like
requests (`GET /v1/messages?from=user`, `GET /v1/status`).

The suite ran three times on the same build: light appearance, dark appearance, and light with
Dynamic Type `accessibility-large` (AX3). 7 tests per run, 21 passed, 0 failed.

| Test | What it taps and checks | Light | Dark | AX3 |
|---|---|---|---|---|
| `test01_onboardingAndPermissions` | Welcome > "Set up this phone"; Permissions > "Allow" notifications, answers the system alert; "Allow" microphone, answers the system alert; both rows switch to "Allowed" with a green LED; "Continue" opens pairing | pass | pass | pass |
| `test02_pairingWithInvalidCodeShowsError` | pastes `this is not a pairing code` > "Pair" shows "This is not an agentring pairing code." with Retry; a well-formed code with an unknown token shows the relay's `401 invalid_pairing_token` and stays on pairing | pass | pass | pass |
| `test03_pairingReachesHomeWithLEDsOn` | fresh token from `POST /v1/pairing-tokens` > "Pair" > Done screen > "Open agentring" > Home: relay row "Connected", agent row "Online", "Call Agent" enabled | pass | pass | pass |
| `test04_messageFromAgentAndReply` | `POST /v1/messages` as the agent > Home shows "1 unread" > Messages shows the text; types a reply > "Send" > the reply is returned by `GET /v1/messages?from=user`; dragging the thread hides the keyboard | pass | pass | pass |
| `test05_callWithAgentOfflineIsBlocked` | closes the agent socket > relay reports `agent_online: false` > Home agent LED goes off, "Call Agent" is disabled, the line under it says the agent is offline and what to start | pass | pass | pass |
| `test06_callWithoutLiveKitShowsError` | agent online > "Call Agent" > relay answers 503 (LiveKit not configured) > error banner "Calls are not set up on your relay (LiveKit)" with a dismiss button | pass | pass | pass |
| `test07_settingsAndUnpairConfirmation` | gear > Settings; "Unpair this phone" opens a confirmation; tapping outside closes it and keeps the pairing; "Unpair this phone" > "Unpair" returns to Welcome | pass | pass | pass |

Screenshots of every step: `docs/screenshots/{light,dark,large}/` (16 per run).

Not clicked in the simulator, verified by code reading only: the QR scanner and torch (the
simulator has no camera; the "No camera available" state is shown instead), "Open Settings" and
"Open notification settings" (they leave the app), the upstream link in About (opens Safari), the
call screen controls (mute, speaker, hang up, answer, decline: they need CallKit and LiveKit), the
join banner, and the notification reply action.

## What the simulator could not verify

| Path | Result |
|---|---|
| Notification Service Extension | Not exercised. `xcrun simctl push` with a payload signed by the relay's own `buildPayload` (`push_secret` read from the `devices` table) was delivered, but CoreSimulatorBridge adds it directly as a notification request: no `NotificationService` process started, and the banner showed the placeholder "New message". A tampered payload showed the same placeholder. So the placeholder path is confirmed; replacing it with the real text, and the "unverified" warning, are not. The HMAC check itself is covered by `PushVerifierTests` in AgentringKit (`swift test`). |
| VoIP push, CallKit ringing, lock screen call | Not testable in the simulator. |
| LiveKit audio, TURN | Not tested: the test relay has no LiveKit. Only the error shown when it is missing was checked. |
| Real APNs delivery | Not tested: no `.p8` on the test relay. The simulator did obtain APNs and VoIP tokens, shown in Settings. |
| QR scanning | Not tested: no camera in the simulator. Pairing used a launch argument that fills the paste field, then a real tap on "Pair". |
| Spanish click-through | The UI tests run in English. The Spanish strings were only seen on the App Store screenshots and the first test attempts. |

## Fixes made from the screenshots

| Seen | Fix |
|---|---|
| Device and relay ids wrapped with a hyphen ("de-v_01M...") in Settings, which corrupts them when read or copied | `InfoRow`: ids longer than 20 characters get their own line, one line, scaled down to fit, never hyphenated |
| The unpair dialog repeated the device id, hyphenated by the system dialog | dialog text now points to the device id under "This phone" (English and Spanish) |
| Settings stacked rows were centred instead of left-aligned | `InfoRow` fills the row width, leading-aligned |
| Permissions: LED rows and icon rows had their text at different x positions | LED column has the same width as the icon column |
| AX3: Home relay state hyphenated ("Connect-ed") and host truncated ("127.…8080") | at accessibility sizes the host moves under the state |
| AX3: Home "Mes-sages" and "1 / unread" broken over lines | at accessibility sizes the unread count goes under the title |
| AX3: message times broken ("12:2 / 7") | time column keeps one line and grows with the text |
| Text field placeholders used the system placeholder grey (about 1.7:1 on Steel in light mode, computed with the WCAG formula) | placeholders use MutedText (5.54:1 on Steel in light, 6.55:1 in dark) |
| Keyboard stayed up over the thread after sending | the thread hides the keyboard when scrolled, and keeps the newest line in view when the keyboard opens or closes |

## Block 1: Hard Gate

- R-02 PASS: `grep` for the em dash character finds none in `app-ios/Agentring`, `app-ios/NotificationService`, both string catalogs, `README.md` and `README.es.md`.
- R-03 PASS: phone layout checked at default size and AX3 in 48 screenshots; after the fixes above there is no clipped or hyphen-broken label, no horizontal overflow. Buttons and rows use `Theme.Metrics.minTapTarget` (44 pt).
- R-17 PASS: the app shows only real values from the relay (hosts, ids, seq, counts of unread messages). No statistics.
- R-18 PASS: no testimonials.
- R-23 PASS: the logo is the status LED set in DESIGN.md; no avatars or people.
- R-24 PASS: the only navigation is Home > Messages and Home > Settings, both exist and were opened by the tests.
- R-25 PASS: text tokens computed in `design/README.md` (MutedText on Steel 5.54:1 light, 6.55:1 dark; Signal on Steel 4.69:1); the placeholder colour was the one failing pair and now uses MutedText.
- R-26 PASS: every button tapped in the click-through did its action; the controls not tappable in the simulator are listed above with what they call.
- R-27 PASS: Messages has empty ("No messages yet" with the command to try), loading ("Loading messages" with the LED) and error (banner with host and Retry) states; Recent calls has an empty state; pairing has pairing and error states; Home shows why calling is blocked.
- R-32 PASS (iOS equivalent): every control is a native `Button`, `NavigationLink`, `TextField` or system dialog, so VoiceOver, Full Keyboard Access and Switch Control reach them; the dialog closes by tapping outside (tested); closing it with Escape on a hardware keyboard is system behaviour and was not tested. Status rows combine LED, title and state into one VoiceOver element.
- R-33 PASS: all changes are in Swift source.
- R-34 PASS: light and dark both ran the full suite; dark screenshots checked.
- R-35 PASS: built, run and clicked through, see the record above.
- R-36 PASS: no security or performance claims in the UI. The README states limitations.
- R-37 PASS: direction is `DESIGN.md`, Design Read declared above.
- R-38 PASS: no fabricated content. The App Store screenshots use an operations exchange written for them (a backup job, log rotation on a host) with no people or statistics.

## Block 2: Purpose-Gate

- R-01 PASS: no gradients; signal red only on calls, alerts, unread and destructive actions (design/README "Signal red scope").
- R-04 PASS: SF Symbols chosen for meaning: phone, text bubble, gear, camera, moon (Focus), tray.
- R-06 PASS: SF Pro for text; SF Mono only for hosts, ids, times and commands, reason in design/README.
- R-07 PASS: no background pattern.
- R-08 PASS: the only arrow is the chevron on the Messages row, the iOS sign for "opens a screen".
- R-09 PASS: no badges; the unread count is text next to a red LED that marks a real state.
- R-10 PASS: no app-made glass; the system iOS 26 navigation buttons and dialog use the system material.
- R-12 PASS: no shadows in the app's own views (design/README).
- R-13 PASS: no glow.
- R-14 PASS: Home is a status panel, one primary action, a list entry and an empty-state panel, each a different shape.
- R-19 PASS: the LED pulses only while ringing or connecting, static with Reduce Motion (MOTION 1).
- R-22 PASS: no illustrations.

## Block 3: Liveliness

- Dials set: ENERGY 1 / RHYTHM 2 / MOTION 1 (DESIGN.md). Yes.
- Output matches the dials: calm greys, panels of different shapes on Home, motion only in the LED. Yes.
- One focal point per screen: Welcome "Set up this phone", Home the status panel and "Call", Messages the thread, call screen the LED. Yes.
- Whitespace structural: 8 to 12 pt inside panels, 16 to 24 pt between them. Yes.
- One accent: signal red, only at call and alert moments. Yes.
- Identity motif: the status LED, repeated on relay, agent, unread, permissions, errors and the logo. Yes.
- Design Read declared: yes (above and in design/README).

## Block 4: Craftsmanship and Quality Locks

- C-1 PASS: decisions are written in design/README with one-line reasons.
- C-2 PASS: no dead controls (see click-through).
- C-3 PASS: Home shows what the user needs at 03:00: is the relay up, is the agent up, call, messages, recent calls.
- C-4 PASS: light, dark and AX3 runs; empty, loading, error states present.
- C-5 PASS: no claims in the UI.
- R-05 PASS: no template layout; screens are app screens built around their task.
- R-11 PASS: radius 10 panels, 8 controls, full circle only for LEDs and call buttons.
- R-15 PASS: buttons say what they do: "Set up this phone", "Pair", "Call homelab", "Unpair this phone", "Open agentring".
- R-16 PASS: no buzzwords in UI or README.
- R-20 PASS: the LED and the rack-panel greys make it recognisable without the name.
- R-21 PASS: follows the system appearance; both themes work.
- R-29 PASS: greys plus signal red, with OK green only for the online LED.
- R-30 PASS: not modelled on another product.
- R-31 PASS: one-line reasons in design/README "Decisions".

## App Store screenshots

`docs/appstore-screenshots/{en,es}/{iphone-medium,iphone-large}/`, 6 PNG per folder, no alpha
(checked with `sips -g hasAlpha`), status bar overridden to 9:41 and cleared afterwards. Medium:
iPhone 17, iOS 27.0, 1206 x 2622. Large: iPhone 18 Pro Max, iOS 27.0, 1320 x 2868, because on
iPhone 17 Pro Max with iOS 26.5 the test could not find `permissions.continue` although the button
was on screen. The cause was not investigated; the click-through tests ran only on iOS 27.0.

The call screenshot comes from a debug launch argument (`-uiTestCallPreview`), not from a real
call, and is compiled out of Release. Message times are the real capture time, so they differ from
the 9:41 in the status bar. The host shown is the local test relay, `127.0.0.1:8080`. The pairing
screenshot shows the "No camera available" state, because the simulator has no camera.

Result: all blocks pass. No item left open.

# antislop Delivery Gate: web calendar

Mode: during (session override). Skills read: core, ui, copywriting, human, code.
`antislop-layoutmobile` is not installed here, so the mobile checks come from R-03 in the core.

**Design Read:** Reading this as an availability instrument for one operator who runs their own
servers, in the "Machine room" rack-panel language of DESIGN.md, dial ENERGY 1 / RHYTHM 2 /
MOTION 1.

Scope: `vigia/web/`, served by the vigía at `/calendario/`. Screenshots: `docs/screenshots/calendario/`.
All test data in those screenshots is a throwaway sample timetable; nothing in the page is seeded in
production. The page was reviewed in Spanish, so labels are quoted as they appeared then.

## Click-through record (R-35)

Real server (`HOST=127.0.0.1`, `tsx src/main.ts`) with the identity header sent as a trusted proxy
would, driven by a script in a real browser. Headless Chromium 153: 82 of 82 checks. WebKit 26.4: 11 of
11. Each check reads the result back from the API, not only from the DOM. No console errors or page
errors in any run.

| Element | Action | Result |
|---|---|---|
| Grid, drag on empty | mouse | dialog with 18:00 to 19:30, also in WebKit |
| Grid, click on empty | mouse | dialog with a 1 h block in the slot clicked |
| Dialog, empty title | Guardar | "Ponle un título al bloque." |
| Dialog, Escape and Cancelar | | closes, ghost removed |
| One-off block, drag | across days | API has the new date and hours |
| Block edges, drag | top and bottom | start and end change, also in WebKit |
| Series, click | | dialog with Aplicar a; "Solo mié 28 oct" hides calendar and repetition |
| Edit one occurrence | title | only that date changes, dashed border |
| Volver a la serie | | exception removed |
| Series, drag | Solo esta vez | one date moves, the 2-weekly others stay |
| Series, drag | Toda la serie | every occurrence moves |
| Series, drag | Cancelar | nothing changes, ghost removed |
| Eliminar esta vez | | one date gone, next one stays |
| Eliminar la serie | two presses | first press asks, second deletes |
| Nuevo bloque, fixed | days, every 2 weeks, end date | stored as entered |
| Fijo, Variable layers | toggle | blocks hide and return |
| Hoy, previous, next | | range changes and returns |
| Semana, Mes | | both views |
| Month, drag across days | | multi-day block 13 to 16 nov |
| Month, drag chip | | dates shift by 7 |
| Month, click chip, click day | | opens edit, opens that week |
| 30 min, Hasta mañana | | status "Ocupado, llamo yo", P1 becomes correo y mensaje, block on the grid |
| Terminar ahora | | status returns |
| Ajustes | save, 150 % | saved via API, validation text |
| Sugerencias | Añadir al horario, Descartar | fixed block created only on accept, dismissed stays gone |
| Keyboard | Tab through toolbar to a block | visible 2 px ring on every stop |
| Keyboard | arrows on a block | ghost moves, one scope question after the keys stop |
| Keyboard | Enter, Escape | opens dialog, closes, focus returns to the block |
| Keyboard | month arrows | roving focus, Enter opens the week |
| Phone, touch (CDP) | swipe | scrolls, no block created |
| Phone, touch | long press and drag on empty | creates |
| Phone, touch | tap, long press and drag | opens, moves |
| Phone, touch | long press without moving, drag handle | handles of 44 px appear, resizes |
| Phone | Calendario, Avisos, Ajustes tabs, day strip | switch and jump |
| States | no blocks, slow API, API down, Reintentar, no session (401), Reduce Motion | see R-27 below |

Fixes made from those runs and the screenshots:

- A three-day variable block was a wall of graphite that hid the now line: the variable block became a
  solid label over a tinted body, so the fixed block underneath stays visible.
- A long block that began above the fold lost its title: the label is now sticky.
- Hidden banner shifted the shell's grid rows, so the phone month view broke: the shell is now a flex column.
- Resizing threw inside the ghost and sent a half-empty PATCH: the drag now starts from the block's own times.
- The browser's click after a long press landed on the re-rendered block and opened the dialog: the guard
  outlives the render.
- 320 x 568 left 65 px of grid, landscape was worse: short phones drop secondary lines, and very short
  viewports let the page scroll with a grid of at least 300 px.
- WebKit's date and time pickers were blocked by the CSP: `style-src` allows inline styles, scripts stay `'self'`.

## Not verified

- Real iOS Safari on a device. Touch drag ran on Chromium's touch emulation; WebKit covered layout, tap,
  mouse drag, sticky, `overflow: clip` and `color-mix`, but not long press. The long-press path relies on
  cancelling `touchmove`, which is the part to try first on the iPhone.
- The real Cloudflare Access path through the tunnel: the proxy was simulated with an identity header from a
  trusted peer. The vigía now accepts only a verified Access JWT (`vigia/src/calendar/README.md`), so that
  path needs its own check.
- A screen reader. Labels and live regions are in place, nobody listened to them.

## Block 1: Hard Gate

All answers no.

- R-02 PASS: no em dash in `vigia/web`, `vigia/src/calendar` or the calendar tests (grep).
- R-03 PASS: no horizontal overflow measured at 320, 390, 680, 800, 844 and 1100 px; targets of 44 px or more measured on the phone.
- R-17 PASS: every number is the user's data or computed from it; suggestion evidence is counted.
- R-18 PASS: no testimonials.
- R-23 PASS: the mark is the project's `design/logo/mark.svg`, unchanged. No avatars.
- R-24 PASS: the tabs and toolbar lead only to views that exist.
- R-25 PASS: computed with the WCAG formula, lowest text pairs 4.69 (Signal on Steel, both modes) and 5.33 (OnSignal on Signal, dark). The skill's script was not at its path, so the formula was run directly.
- R-26 PASS: every control exercised above.
- R-27 PASS: empty ("Aún no hay bloques", with what to do), loading (connecting LED and text), error (what failed and Reintentar), 401 ("Tu sesión ha caducado"), both calendars hidden.
- R-28 PASS: no FAQ.
- R-32 PASS: all reachable by Tab, native `<dialog>` for Escape and focus trap, no `outline: none`. Keyboard path for drag: arrows, Shift+arrows, and Nuevo bloque for creating.
- R-33 PASS: no patch scripts in the repo.
- R-34 PASS: light and dark follow the system, looked at both on desktop and phone.
- R-35 PASS: record above.
- R-36 PASS: no claims.
- R-37 PASS: DESIGN.md applied. One extension to confirm with the maintainer: DESIGN.md keeps green "only for the online LED", and here the Normal rule uses it, read as "reachable, the line is live".
- R-38 PASS: placeholders say what goes there (`Clase, viaje, examen`), real data only.

## Block 2: Purpose-Gate

All answers no.

- R-01: no decorative gradient. The radial highlight is the LED's "soft inner highlight" from DESIGN.md; the half LED is a hard split.
- R-04: no icon set. Chevrons and plus are plain characters, the LED is the only mark.
- R-06: system SF Pro as DESIGN.md asks, tabular digits for times, no monospace, no tracked uppercase.
- R-07: the hour rules are the calendar's instrument, not a texture.
- R-08: no arrows. R-09: no badges. R-10: no blur. R-13: no glow. R-14: no cards. R-22: no illustrations.
- R-12: no shadows; dialogs separate by hairline and scrim.
- R-19: only the connecting LED moves, while loading; with Reduce Motion it is a static ring (measured `animation: none`). Ringing pulse not used, because nothing rings on this page.

## Block 3: Liveliness

All answers yes.

- Dials: ENERGY 1 / RHYTHM 2 / MOTION 1, from DESIGN.md. Rhythm: dense grid, looser rail.
- Focal point: the "Ahora" sentence on every screen; the week grid is the work area under it.
- Whitespace: 8 to 12 inside modules, hairlines and the Steel fill between them.
- One accent: Signal red appears only on what rings or alarms (P1 or P2 that will call, call LEDs in Por qué te avisé así), the error banner, and the delete button.
- Identity motif: the LED as the rule. Lit, half and off differ by shape, so the rule survives without colour. Off means nothing rings, which is what No molestar does.

## Block 4: Craftsmanship and Quality Locks

All answers no.

- C-1 to C-5 PASS: reasons below, states and themes above, nothing fabricated.
- R-05 PASS: layout built around the decision "will it ring me now, and when": status first, then the grid, not sidebar plus stat row.
- R-11 PASS: 10 panels, 8 controls, 6 blocks, full circle only on LEDs.
- R-15 PASS: "Nuevo bloque", "Añadir al horario", "Terminar ahora", "Guardar ajustes".
- R-16 PASS: no buzzwords.
- R-20 PASS: the rule LEDs and the label-over-tint block only make sense in this product.
- R-21 PASS: follows the system, as the brief asks, no toggle needed.
- R-29 PASS: greys plus Signal, plus the status green.
- R-30 PASS: no product cloned.

R-31, one line each:

- Fixed is a Steel fill and variable a graphite label over a tint, because variable wins and must read as stuck on top.
- Variable sits inset when it overlaps, so the block it overrides stays visible.
- The status band comes first because the page answers "what happens if something falls now".
- Three days on the phone, because seven columns leave 46 px per block.
- Long press for touch drag, because a direct drag would fight scrolling; handles appear only after it.
- Phone tabs, because the rail cannot sit beside the grid and must not hide under 24 hours of it.
- Bottom "+" on the phone, because the toolbar has no 44 px left at 360 px.

Result: all blocks pass, with the items in "Not verified" and the green extension under R-37 left open for the maintainer.
