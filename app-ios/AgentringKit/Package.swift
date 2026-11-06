// swift-tools-version: 6.4
import PackageDescription

let package = Package(
    name: "AgentringKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "AgentringKit", targets: ["AgentringKit"]),
    ],
    targets: [
        .target(name: "AgentringKit"),
        .testTarget(
            name: "AgentringKitTests",
            dependencies: ["AgentringKit"]
        ),
    ]
)
