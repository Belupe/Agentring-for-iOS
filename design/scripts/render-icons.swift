// Rasterizes icon SVGs to square PNGs with AppKit's built-in SVG support (no packages).
// Usage: swift design/scripts/render-icons.swift [--size N] [--opaque] <in.svg> <out.png> ...
// --opaque writes RGB without alpha: the App Store rejects an alpha channel on the default icon.
import AppKit

func render(_ input: String, _ output: String, size: Int, opaque: Bool) throws {
    guard let image = NSImage(contentsOf: URL(fileURLWithPath: input)) else {
        throw NSError(domain: "render", code: 1, userInfo: [NSLocalizedDescriptionKey: "cannot load \(input)"])
    }
    let info = opaque ? CGImageAlphaInfo.noneSkipLast.rawValue : CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: info) else {
        throw NSError(domain: "render", code: 2)
    }
    ctx.interpolationQuality = .high
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    image.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
    NSGraphicsContext.restoreGraphicsState()
    let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
    try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output))
}

var args = Array(CommandLine.arguments.dropFirst())
var size = 1024, opaque = false
if let i = args.firstIndex(of: "--size") { size = Int(args[i + 1])!; args.removeSubrange(i...i + 1) }
if let i = args.firstIndex(of: "--opaque") { opaque = true; args.remove(at: i) }
precondition(!args.isEmpty && args.count % 2 == 0, "pairs of <in.svg> <out.png>")
for i in stride(from: 0, to: args.count, by: 2) {
    try render(args[i], args[i + 1], size: size, opaque: opaque)
    print("wrote \(args[i + 1]) (\(size)px\(opaque ? ", no alpha" : ""))")
}
