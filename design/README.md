# design/

Logo sources, icon rendering and the reasoning behind the iOS design system. Direction lives in
`../DESIGN.md` ("Machine room"); the SwiftUI side is `app-ios/Agentring/Design/`.

**Design Read:** Reading this as an on-call utility app for people who run their own servers, in a
rack-panel "machine room" language, dial ENERGY 1 / RHYTHM 2 / MOTION 1.

## Files

| Path | What |
|---|---|
| `logo/mark.svg` | the mark, transparent, light-mode colours |
| `logo/icon-light.svg` | app icon, default appearance (mark on a steel plate, opaque) |
| `logo/icon-dark.svg` | app icon, dark appearance (transparent, iOS supplies the backdrop) |
| `logo/icon-tinted.svg` | app icon, tinted appearance (grayscale on black, iOS maps luminance to the tint) |
| `scripts/render-icons.swift` | rasterizes SVGs to PNG with AppKit, no packages |

Regenerate the icons after editing an SVG:

```sh
A=app-ios/Agentring/Resources/Assets.xcassets/AppIcon.appiconset
swift design/scripts/render-icons.swift --opaque design/logo/icon-light.svg $A/AppIcon-light.png \
  design/logo/icon-tinted.svg $A/AppIcon-tinted.png
swift design/scripts/render-icons.swift design/logo/icon-dark.svg $A/AppIcon-dark.png
```

The default icon is written without alpha because App Store validation rejects it. The asset
catalog holds one 1024 universal iOS icon with `dark` and `tinted` appearances (iOS 18+; older
systems use the default one).

## The mark

A status LED seated in a panel bezel, with one pulse ring. Geometry on a 1024 grid, centre 512:
LED r160, recessed well r186, bezel r222, pulse ring r300 with a 40 stroke at 70 % opacity. The
artwork spans 63 % of the canvas, leaving margin for the system mask.

- One ring, not several: the ring is a still frame of the ringing pulse that `StatusLED` animates
  in the app, so the icon and the in-app indicator are the same object. Two rings read as a target.
- Soft radial highlight inside the LED instead of a hard specular ellipse: DESIGN.md asks for a
  "soft inner highlight", and the glossy ellipse made it read as a record button.
- Bezel in graphite, not red: the dark ring is what makes it hardware (a panel LED), and it keeps
  the red to the LED and the pulse.
- Checked at 87 px (29 pt at 3x) and 1024 px: the ring, bezel and LED stay separate at 87 px.
- `LogoMark` in SwiftUI draws the same geometry, so in-app use never needs a bitmap.

## Colour tokens

Colour sets in `Assets.xcassets`, read through `Palette` in `Theme.swift`.

| Token | Light | Dark | Use |
|---|---|---|---|
| Graphite | #22262B | #E9ECEF | primary text, filled controls, focus ring |
| Steel | #E9ECEF | #22262B | panels, secondary buttons |
| Panel | #F7F8F9 | #181B1F | screen background |
| Hairline | #C9CED4 | #3A4047 | separators and panel borders (decorative) |
| MutedText | #565E68 | #A3ABB4 | secondary text, identifiers, pressed primary fill |
| Signal | **#C9223A** | #FF4D5E | calls, urgent, alerts only |
| OnSignal | #FFFFFF | #181B1F | text and glyphs on a Signal fill (added) |
| OK | #1F8A5B | #3CC985 | the "online" LED only |

Two changes from DESIGN.md, both forced by contrast:

- **Signal light is #C9223A, not #D7263D.** #D7263D on Steel is 4.18:1 and fails body text; the
  darker red passes on both surfaces and stays the same hue.
- **OnSignal is new.** White on the dark-mode red #FF4D5E is 3.24:1, so labels on a red fill in dark
  mode are near-black (5.33:1).

## Contrast (WCAG 2.x, computed with the antislop-human formula)

Text tokens, both modes:

| Pair | Light | Dark | Verdict |
|---|---|---|---|
| Graphite on Panel | 14.31 | 14.57 | pass |
| Graphite on Steel | 12.83 | 12.83 | pass |
| MutedText on Panel | 6.18 | 7.44 | pass |
| MutedText on Steel | 5.54 | 6.55 | pass |
| Signal on Panel | 5.23 | 5.33 | pass |
| Signal on Steel | 4.69 | 4.69 | pass |
| OnSignal on Signal | 5.57 | 5.33 | pass |
| Panel on Graphite (primary button label) | 14.31 | 14.57 | pass |
| Panel on MutedText (primary, pressed) | 6.18 | 7.44 | pass |
| Graphite on Hairline (secondary, pressed) | 9.61 | 8.84 | pass |

Non-text (3:1):

| Pair | Light | Dark | Verdict |
|---|---|---|---|
| OK LED on Panel | 4.08 | 8.13 | pass |
| OK LED on Steel | 3.66 | 7.16 | pass |
| Off LED rim (MutedText) on Panel | 6.18 | 7.44 | pass |
| Focus ring (Graphite) on Panel | 14.31 | 14.57 | pass |
| Hairline on Panel / Steel | 1.49 / 1.34 | 1.65 / 1.45 | decorative only |

OK green fails as text (4.08 and 3.66 in light mode), which matches DESIGN.md: it is never text.
Hairline never carries meaning on its own: every control is identified by its label or fill.

## Decisions (one line each)

- **Palette:** cool greys plus one red, because a rack panel is grey metal and the only colour on
  it is a lit indicator.
- **Signal red scope:** red appears only on hang-up, the destructive button, the error banner and
  ringing or alert LEDs, so red always means "act on this".
- **Answer button is graphite, not green:** green belongs to the "online" LED alone; a second
  meaning would dilute both.
- **Destructive button is outlined, filled only while pressed:** unpair and decline are not alerts,
  so they carry red in the label and border and only fill when the action is armed.
- **Typography:** SF Pro with Dynamic Type for native legibility; SF Mono only for hosts, ids and
  status codes, where exact characters matter; monospaced digits for times so they do not jitter.
- **Section headers in sentence case, semibold, muted:** hierarchy by weight, not by uppercase
  tracking.
- **Radius 10 for panels, 8 for controls, full circle for LEDs and call buttons:** the circle is
  reserved for things that mirror physical round controls.
- **No shadows:** panels separate by steel fill and hairline like modules in a rack; the call
  sheet is the only elevated surface.
- **Spacing scale 2/4/8/12/16/24/32:** dense inside panels (8 to 12), looser between them (16 to
  24), which gives the "consistent with a few breaks" rhythm of RHYTHM 2.
- **Motion:** only the LED pulses, and only while ringing (1.4 s) or connecting (2.2 s); with
  Reduce Motion it becomes a static ring. Loading rows use the connecting LED, not a spinner.
- **Icons:** SF Symbols chosen for meaning (phone, mic, speaker, tray); no decorative glyphs.
- **Logo:** a round status LED with a pulse, as DESIGN.md sets; no lockup file, because
  the wordmark is set live in SF Pro next to `LogoMark` and stays localizable and Dynamic Type aware.
