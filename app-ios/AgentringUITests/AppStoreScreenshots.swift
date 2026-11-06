import XCTest

/// App Store Connect screenshots in one language. Skipped unless `TEST_RUNNER_APPSTORE_LANG` is
/// `en` or `es`; written to `<SCREENSHOT_DIR>/<SCREENSHOT_SET>/`. Needs the relay harness, like
/// the click-through tests, and an agent name set on the relay (`AGENTRING_AGENT_NAME`).
@MainActor
final class AppStoreScreenshots: XCTestCase {
    private var app: XCUIApplication!
    private var relay: RelayHarness!
    private var lang = "en"

    private struct Copy {
        let backupDone: String
        let diskWarning: String
        let reply: String
        let rotated: String
        let callReason: String
    }

    private static let copy: [String: Copy] = [
        "en": Copy(
            backupDone: "Nightly backup of /srv/data finished on homelab at 03:12. Checksums verified.",
            diskWarning: "/var on homelab is almost full because of old logs. Rotate them now?",
            reply: "Yes, rotate them and keep the last 7 days.",
            rotated: "Done. Logs older than 7 days moved to the archive share. /var has room again.",
            callReason: "The backup job on homelab failed twice. Can we look at it together?"),
        "es": Copy(
            backupDone: "La copia nocturna de /srv/data terminó en homelab a las 03:12. Sumas verificadas.",
            diskWarning: "/var en homelab está casi lleno por logs antiguos. ¿Los roto ahora?",
            reply: "Sí, rótalos y guarda los últimos 7 días.",
            rotated: "Hecho. Los logs de más de 7 días están en el recurso de archivo. /var vuelve a tener sitio.",
            callReason: "La copia de seguridad de homelab ha fallado dos veces. ¿Lo miramos juntos?"),
    ]

    override func setUp() async throws {
        guard let l = ProcessInfo.processInfo.environment["APPSTORE_LANG"], Self.copy[l] != nil else {
            throw XCTSkip("Set TEST_RUNNER_APPSTORE_LANG=en or es to capture App Store screenshots")
        }
        lang = l
        let harness = try RelayHarness()
        relay = harness
        app = XCUIApplication()
        addTeardownBlock { harness.disconnectAgent() }
    }

    func testCaptureAppStoreSet() async throws {
        let copy = Self.copy[lang]!

        launch(["-uiTestReset"])
        snap("01-welcome")

        tap("welcome.setup")
        tap("permissions.continue")
        XCTAssertTrue(element("pairing.title").waitForExistence(timeout: 5))
        snap("02-pairing")

        try await relay.connectAgent()
        launch(["-uiTestReset", "-pairingPayload", try await relay.pairingPayload()])
        tap("welcome.setup")
        tap("permissions.continue")
        tap("pairing.pair")
        tap("done.open")
        XCTAssertTrue(waitForLabel(element("home.agent"), contains: lang == "es" ? "Conectado" : "Online"))

        try await relay.sendAgentMessage(copy.backupDone)
        try await relay.sendAgentMessage(copy.diskWarning)
        XCTAssertTrue(element("home.messages").waitForExistence(timeout: 5))
        try await Task.sleep(for: .seconds(2))
        snap("03-home")

        tap("home.messages")
        let composer = element("messages.composer")
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        composer.typeText(copy.reply)
        tap("messages.send")
        let replied = try await relay.waitForUserMessage(copy.reply)
        XCTAssertTrue(replied)
        try await relay.sendAgentMessage(copy.rotated)
        let last = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "/var")).element(boundBy: 1)
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        if app.keyboards.count > 0 {
            element("messages.list").swipeDown()
            _ = app.keyboards.firstMatch.waitForNonExistence(timeout: 3)
        }
        try await Task.sleep(for: .seconds(2))
        snap("04-messages")

        app.navigationBars.buttons.firstMatch.tap()
        tap("home.settings")
        XCTAssertTrue(element("settings.unpair").waitForExistence(timeout: 5))
        snap("05-settings")

        // Keeps the pairing from the previous launch; the call screen needs it for the agent name.
        launch(["-uiTestCallPreview", copy.callReason])
        try await Task.sleep(for: .seconds(2))
        snap("06-call")
    }

    // MARK: - Helpers

    private func launch(_ args: [String]) {
        app.terminate()
        let locale = lang == "es" ? "es_ES" : "en_US"
        app.launchArguments = args + ["-AppleLanguages", "(\(lang))", "-AppleLocale", locale]
        app.launch()
    }

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    private func tap(_ id: String) {
        let e = element(id)
        XCTAssertTrue(e.waitForExistence(timeout: 15), "\(id) not found")
        var tries = 0
        while !e.isHittable && tries < 6 {
            app.swipeUp()
            tries += 1
        }
        e.tap()
    }

    private func waitForLabel(_ e: XCUIElement, contains text: String, timeout: TimeInterval = 10) -> Bool {
        let exp = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", text), object: e)
        return XCTWaiter.wait(for: [exp], timeout: timeout) == .completed
    }

    private func snap(_ name: String) {
        let set = ProcessInfo.processInfo.environment["SCREENSHOT_SET"] ?? "appstore"
        Screenshots.take(name, folder: set, test: self)
    }
}
