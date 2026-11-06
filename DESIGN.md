# DESIGN.md: agentring for iOS

Direction: **"Machine room"**. Utilitarian and sober, like
a rack panel: cool greys, high contrast, signal red reserved for calls and alerts. Dense with
information. Logo: a round status LED with a pulse.

Dial: ENERGY 1 / RHYTHM 2 / MOTION 1

## Identity

- The app is the phone that rings when infrastructure needs you. It should feel like equipment
  you trust at 03:00, not like a consumer chat app.
- Identity motif: **the status LED**. A small circular indicator with a soft inner highlight. It
  appears wherever state matters: relay connection, agent presence, call state, unread messages.
  It is the only "decorative" element and it always carries meaning.
- Voice: short, factual, operator-style. Times and hosts first. Example: "server not responding, call at 03:12".

## Palette (light / dark follow the system; both must work)

| Token | Light | Dark | Use |
|---|---|---|---|
| graphite | #22262B | #E9ECEF | primary text, filled controls |
| steel | #E9ECEF | #22262B | grouped backgrounds, panels |
| panel | #F7F8F9 | #181B1F | screen background |
| hairline | #C9CED4 | #3A4047 | separators, panel borders |
| muted text | #565E68 | #A3ABB4 | secondary text (must pass 4.5:1 on panel and steel) |
| signal red (accent) | #D7263D | #FF4D5E | ONLY calls, urgent, alerts, the "ring" moment |
| ok green (status) | #1F8A5B | #3CC985 | ONLY the LED "online / connected" state |

Signal red is the single accent. It is never used for generic buttons, links or decoration.

## Typography

- SF Pro (system font) for everything: native legibility, Dynamic Type. Weights carry hierarchy
  (semibold titles, regular body), no oversized hero type.
- SF Mono only for machine identifiers where alignment and exact characters matter: relay host,
  device id, call ids, timestamps in logs. Never for headings.
- Numbers that change (durations, times) use monospaced digits.

## Shape and depth

- Radius: 10 pt for panels, 8 pt for buttons and fields, full circle only for LEDs and the
  answer/hang-up call buttons (round because they mirror the native phone controls).
- No shadows except the call screen sheet. Panels are separated by hairlines and the steel fill,
  like modules in a rack.

## Motion

- Only the LED moves: a slow pulse while something is ringing or connecting. Respect Reduce Motion
  (no pulse, static ring instead). Everything else uses standard system transitions.

## Icons

- SF Symbols, chosen for meaning (phone, waveform, antenna, server). No sparkles, robots or magic.
