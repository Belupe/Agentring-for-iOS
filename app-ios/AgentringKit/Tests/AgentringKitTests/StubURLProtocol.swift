import Foundation

struct StubResponse: Sendable {
    var status: Int = 200
    var body: String = ""
}

struct RecordedRequest: Sendable {
    let method: String
    let url: URL
    let headers: [String: String]
    let body: Data?

    var path: String { url.path }
    var query: [String: String] {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { _, b in b })
    }
    var bodyString: String? { body.map { String(decoding: $0, as: UTF8.self) } }
}

/// Serves queued responses and records requests. Each `StubServer` owns a URLSession whose
/// requests carry its id in the host, so concurrent tests do not share queues.
final class StubServer: @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var servers: [String: StubServer] = [:]

    let id = UUID().uuidString.lowercased()
    private var queue: [StubResponse] = []
    private(set) var requests: [RecordedRequest] = []

    var baseURL: URL { URL(string: "https://\(id).stub.test")! }

    lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }()

    init() {
        Self.lock.withLock { Self.servers[id] = self }
    }

    func enqueue(_ status: Int = 200, _ body: String = "") {
        Self.lock.withLock { queue.append(StubResponse(status: status, body: body)) }
    }

    func takeRequests() -> [RecordedRequest] {
        Self.lock.withLock {
            defer { requests.removeAll() }
            return requests
        }
    }

    fileprivate static func handle(_ request: URLRequest) -> StubResponse? {
        guard let host = request.url?.host, let id = host.split(separator: ".").first else { return nil }
        return lock.withLock {
            guard let server = servers[String(id)] else { return nil }
            server.requests.append(RecordedRequest(
                method: request.httpMethod ?? "GET",
                url: request.url!,
                headers: request.allHTTPHeaderFields ?? [:],
                body: request.httpBody ?? request.httpBodyStream.map(readAll)
            ))
            return server.queue.isEmpty ? StubResponse(status: 599, body: "") : server.queue.removeFirst()
        }
    }

    private static func readAll(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buf, maxLength: buf.count)
            if n <= 0 { break }
            data.append(buf, count: n)
        }
        return data
    }
}

final class StubURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let stub = StubServer.handle(request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: stub.status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(stub.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
