import SwiftUI

/// The agentring mark, same geometry as design/logo/mark.svg (1024 grid): LED r160, well r186,
/// bezel r222, pulse ring r300 w40. Static: only state LEDs move in the app.
struct LogoMark: View {
    var size: CGFloat

    @Environment(\.colorScheme) private var colorScheme

    init(size: CGFloat = 64) {
        self.size = size
    }

    var body: some View {
        let u = size / 1024
        ZStack {
            Circle()
                .stroke(Palette.signal.opacity(0.7), lineWidth: 40 * u)
                .frame(width: 600 * u, height: 600 * u)
            Circle()
                .fill(bezel)
                .frame(width: 444 * u, height: 444 * u)
            Circle()
                .fill(well)
                .frame(width: 372 * u, height: 372 * u)
            Circle()
                .fill(RadialGradient(colors: dome, center: UnitPoint(x: 0.36, y: 0.32),
                                     startRadius: 0, endRadius: 210 * u))
                .overlay {
                    Circle().fill(RadialGradient(colors: [.white.opacity(0.45), .white.opacity(0)],
                                                 center: UnitPoint(x: 0.36, y: 0.30),
                                                 startRadius: 0, endRadius: 78 * u))
                }
                .frame(width: 320 * u, height: 320 * u)
        }
        .frame(width: size, height: size)
        .accessibilityElement()
        .accessibilityLabel(Text(verbatim: "agentring"))
        .accessibilityAddTraits(.isImage)
    }

    private var dark: Bool { colorScheme == .dark }
    private var bezel: Color { dark ? Color(red: 0x4A / 255, green: 0x51 / 255, blue: 0x59 / 255)
                                    : Color(red: 0x22 / 255, green: 0x26 / 255, blue: 0x2B / 255) }
    private var well: Color { dark ? Color(red: 0x0E / 255, green: 0x10 / 255, blue: 0x13 / 255)
                                   : Color(red: 0x12 / 255, green: 0x14 / 255, blue: 0x17 / 255) }
    private var dome: [Color] {
        dark ? [Color(red: 1, green: 0x7A / 255, blue: 0x87 / 255), Palette.signal,
                Color(red: 0xC9 / 255, green: 0x22 / 255, blue: 0x3A / 255)]
             : [Color(red: 0xF2 / 255, green: 0x5A / 255, blue: 0x6B / 255), Palette.signal,
                Color(red: 0xA8 / 255, green: 0x1C / 255, blue: 0x31 / 255)]
    }
}

#Preview("LogoMark, light") {
    LogoSample()
}

#Preview("LogoMark, dark") {
    LogoSample().preferredColorScheme(.dark)
}

private struct LogoSample: View {
    var body: some View {
        HStack(alignment: .center, spacing: Theme.Spacing.xl) {
            LogoMark(size: 29)
            LogoMark(size: 64)
            HStack(spacing: Theme.Spacing.s) {
                LogoMark(size: 40)
                Text(verbatim: "agentring").font(Theme.Fonts.screenTitle).foregroundStyle(Palette.graphite)
            }
        }
        .padding(Theme.Spacing.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .panelBackground()
    }
}
