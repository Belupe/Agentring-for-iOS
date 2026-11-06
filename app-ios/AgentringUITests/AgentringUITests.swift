import XCTest

/// Click-through of the app against a local relay. Each test starts from a wiped app
/// (`-uiTestReset`) and, where it needs one, pairs with a fresh token from the relay.
/// Screenshots are attached as `<set>-<name>`; the set (light, dark, large) comes from
/// `TEST_RUNNER_SCREENSHOT_SET`.
@MainActor
final class AgentringUITests: XCTestCase {
    private var app: XCUIApplication!
    private var relay: RelayHarness!
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    /// System alerts follow the simulator's language, not the app's.
    private static let allowTitles = ["Allow", "OK", "Permitir", "Aceptar"]

    override func setUp() async throws {
        // continueAfterFailure = false hangs the tear down of async UI tests (Xcode 27.1), so a
        // failed step lets the test run on and fail its later assertions instead.
        let harness = try RelayHarness()
        relay = harness
        app = XCUIApplication()
        addTeardownBlock { harness.disconnectAgent() }
    }

    // MARK: - Tests

    func test01_onboardingAndPermissions() throws {
        launch()
        snap("01-welcome")
        tap("welcome.setup")

        XCTAssertTrue(element("permissions.title").waitForExistence(timeout: 5))
        snap("02-permissions")

        addUIInterruptionMonitor(withDescription: "Permission alerts") { alert in
            for title in Self.allowTitles where alert.buttons[title].exists {
                alert.buttons[title].tap()
                return true
            }
            return false
        }

        for permission in ["notifications", "microphone"] {
            // Uninstalling the app does not always reset the notification grant on the simulator;
            // erase the simulator to see the system alerts again.
            if element("permissions.\(permission).allow").waitForExistence(timeout: 3) {
                tap("permissions.\(permission).allow")
                acceptSystemAlert()
            } else {
                print("\(permission) was already granted; no system alert to answer")
            }
            XCTAssertTrue(element("permissions.\(permission).granted").waitForExistence(timeout: 10),
                          "\(permission) should show Allowed after the system alert")
        }
        snap("03-permissions-granted")

        tap("permissions.continue")
        XCTAssertTrue(element("pairing.title").waitForExistence(timeout: 5))
        snap("04-pairing")
    }

    func test02_pairingWithInvalidCodeShowsError() throws {
        launch(payload: "this is not a pairing code")
        goToPairing()
        tap("pairing.pair")
        let error = element("pairing.error")
        XCTAssertTrue(error.waitForExistence(timeout: 5), "a malformed code must show an error")
        snap("05-pairing-invalid")

        // Well-formed code, unknown token: the relay refuses it.
        launch(payload: #"{"v":1,"relay_url":"\#(relay.baseURL.absoluteString)","pairing_token":"pt_not_a_real_token"}"#)
        goToPairing()
        tap("pairing.pair")
        XCTAssertTrue(element("pairing.error").waitForExistence(timeout: 10), "a refused token must show an error")
        XCTAssertFalse(element("home.relay").exists)
        snap("06-pairing-refused")
    }

    func test03_pairingReachesHomeWithLEDsOn() async throws {
        try await relay.connectAgent()
        try await pairFresh(snapDone: true)

        let relayLine = element("home.relay")
        let agentLine = element("home.agent")
        XCTAssertTrue(waitForLabel(relayLine, contains: "Connected"), "relay LED: \(relayLine.label)")
        XCTAssertTrue(waitForLabel(agentLine, contains: "Online"), "agent LED: \(agentLine.label)")
        XCTAssertTrue(element("home.call").isEnabled, "Call should be enabled with the agent online")
        snap("08-home-online")
    }

    func test04_messageFromAgentAndReply() async throws {
        try await relay.connectAgent()
        try await pairFresh()
        XCTAssertTrue(waitForLabel(element("home.relay"), contains: "Connected"))

        let incoming = "disk /var at 91% on homelab \(Int.random(in: 1000...9999))"
        try await relay.sendAgentMessage(incoming)
        XCTAssertTrue(waitForLabel(element("home.messages"), contains: "unread"), "Home should count the unread message")
        snap("09-home-unread")

        tap("home.messages")
        let line = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", incoming)).firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 10), "the agent's message should appear in Messages")
        snap("10-messages-incoming")

        let reply = "ack, cleaning logs \(Int.random(in: 1000...9999))"
        let composer = element("messages.composer")
        composer.tap()
        composer.typeText(reply)
        tap("messages.send")
        let arrived = try await relay.waitForUserMessage(reply)
        XCTAssertTrue(arrived, "the reply should reach the relay (GET /v1/messages?from=user)")
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", reply)).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 5))
        dismissKeyboard()
        snap("11-messages-replied")
    }

    func test05_callWithAgentOfflineIsBlocked() async throws {
        try await relay.connectAgent()
        try await pairFresh()
        XCTAssertTrue(waitForLabel(element("home.agent"), contains: "Online"))

        relay.disconnectAgent()
        try await relay.waitForPresence(false)
        XCTAssertTrue(waitForLabel(element("home.agent"), contains: "Offline"), "agent LED should go off")
        let call = element("home.call")
        XCTAssertFalse(call.isEnabled, "Call must be disabled while the agent is offline")
        let reason = element("home.callBlocked")
        XCTAssertTrue(reason.waitForExistence(timeout: 5))
        XCTAssertTrue(reason.label.contains("offline"), "reason: \(reason.label)")
        snap("12-home-agent-offline")
    }

    func test06_callWithoutLiveKitShowsError() async throws {
        try await relay.connectAgent()
        try await pairFresh()
        XCTAssertTrue(waitForLabel(element("home.agent"), contains: "Online"))

        tap("home.call")
        let error = element("home.callError")
        XCTAssertTrue(error.waitForExistence(timeout: 15), "a relay without LiveKit must show why the call failed")
        snap("13-home-call-error")
    }

    func test07_settingsAndUnpairConfirmation() async throws {
        try await relay.connectAgent()
        try await pairFresh()

        tap("home.settings")
        XCTAssertTrue(element("settings.unpair").waitForExistence(timeout: 5))
        snap("14-settings")

        let unpair = element("settings.unpair")
        scrollTo(unpair)
        unpair.tap()
        let confirm = app.buttons["Unpair"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "unpair must ask for confirmation")
        snap("15-settings-unpair-confirm")

        // iOS 26 and later show the dialog as a popover with no Cancel button; a tap outside cancels.
        let cancel = app.buttons["Cancel"].firstMatch
        let dismissRegion = app.otherElements["PopoverDismissRegion"].firstMatch
        if cancel.exists {
            cancel.tap()
        } else if dismissRegion.exists {
            dismissRegion.tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
        }
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5), "the dialog should close without unpairing")
        XCTAssertTrue(unpair.waitForExistence(timeout: 5), "cancelling keeps the phone paired")

        unpair.tap()
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(element("welcome.setup").waitForExistence(timeout: 10), "unpairing returns to onboarding")
    }

    // MARK: - Flows

    private func launch(payload: String? = nil) {
        app.terminate()
        // English UI whatever the simulator's language, so label assertions are stable.
        app.launchArguments = ["-uiTestReset", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        if let payload { app.launchArguments += ["-pairingPayload", payload] }
        app.launch()
    }

    private func goToPairing() {
        tap("welcome.setup")
        tap("permissions.continue")
        XCTAssertTrue(element("pairing.pair").waitForExistence(timeout: 5))
    }

    /// Onboarding without granting anything, then pairing with a fresh token, then Home.
    private func pairFresh(snapDone: Bool = false) async throws {
        let payload = try await relay.pairingPayload()
        launch(payload: payload)
        goToPairing()
        if snapDone { snap("07a-pairing-prefilled") }
        tap("pairing.pair")
        let open = element("done.open")
        XCTAssertTrue(open.waitForExistence(timeout: 15), "pairing should reach the Done screen")
        if snapDone { snap("07-paired") }
        scrollTo(open)
        open.tap()
        XCTAssertTrue(element("home.relay").waitForExistence(timeout: 10), "Done should open Home")
    }

    // MARK: - Helpers

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    private func tap(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
        let e = element(id)
        XCTAssertTrue(e.waitForExistence(timeout: 10), "\(id) not found", file: file, line: line)
        scrollTo(e)
        e.tap()
    }

    private func scrollTo(_ e: XCUIElement) {
        var tries = 0
        while !e.isHittable && tries < 6 {
            app.swipeUp()
            tries += 1
        }
    }

    private func acceptSystemAlert() {
        let alert = springboard.alerts.firstMatch
        if alert.waitForExistence(timeout: 5) {
            snap("system-alert-\(Int(Date().timeIntervalSince1970))", keep: false)
            for title in Self.allowTitles where alert.buttons[title].exists {
                alert.buttons[title].tap()
                return
            }
        }
        // The interruption monitor only fires on the next interaction with the app.
        app.tap()
    }

    /// The thread dismisses the keyboard when it scrolls.
    private func dismissKeyboard() {
        guard app.keyboards.count > 0 else { return }
        element("messages.list").swipeDown()
        _ = app.keyboards.firstMatch.waitForNonExistence(timeout: 3)
    }

    private func waitForLabel(_ e: XCUIElement, contains text: String, timeout: TimeInterval = 10) -> Bool {
        let predicate = NSPredicate(format: "label CONTAINS %@", text)
        let exp = XCTNSPredicateExpectation(predicate: predicate, object: e)
        return XCTWaiter.wait(for: [exp], timeout: timeout) == .completed
    }

    private func snap(_ name: String, keep: Bool = true) {
        let set = ProcessInfo.processInfo.environment["SCREENSHOT_SET"] ?? "light"
        Screenshots.take(name, folder: set, test: self, keep: keep)
    }
}

/// Screenshots go to the result bundle and, when `TEST_RUNNER_SCREENSHOT_DIR` is set, straight to
/// `<dir>/<folder>/<name>.png` on the Mac (the simulator runner can write to host paths).
@MainActor enum Screenshots {
    static func take(_ name: String, folder: String, test: XCTestCase, keep: Bool = true) {
        let screenshot = XCUIScreen.main.screenshot()
        let shot = XCTAttachment(screenshot: screenshot)
        shot.name = "\(folder)-\(name)"
        shot.lifetime = keep ? .keepAlways : .deleteOnSuccess
        test.add(shot)
        guard keep, let dir = ProcessInfo.processInfo.environment["SCREENSHOT_DIR"] else { return }
        let url = URL(fileURLWithPath: dir).appending(path: folder)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try? screenshot.pngRepresentation.write(to: url.appending(path: "\(name).png"))
    }
}
