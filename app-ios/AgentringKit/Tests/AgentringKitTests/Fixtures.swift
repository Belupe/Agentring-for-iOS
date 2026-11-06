import Foundation

enum Fixtures {
    /// Repo-level `protocol/`: five levels up from app-ios/AgentringKit/Tests/AgentringKitTests/Fixtures.swift.
    static let protocolDir: URL = (0..<5).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        .appendingPathComponent("protocol")

    static func eventFiles() throws -> [URL] {
        let dir = protocolDir.appendingPathComponent("examples/events")
        return try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    static func data(_ relativePath: String) throws -> Data {
        try Data(contentsOf: protocolDir.appendingPathComponent(relativePath))
    }

    /// Parses JSON into Foundation objects so documents compare independent of key order.
    static func object(_ data: Data) throws -> NSObject {
        try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) as! NSObject
    }

    static func object(_ json: String) throws -> NSObject {
        try object(Data(json.utf8))
    }
}
