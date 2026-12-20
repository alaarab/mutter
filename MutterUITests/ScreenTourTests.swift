import XCTest

final class ScreenTourTests: XCTestCase {
    private var app: XCUIApplication!
    private var trustPromptCaptured = false

    private static let connectAttemptLimit = 3
    private static let connectAttemptSeconds: TimeInterval = 45
    private static let leaveSessionSeconds: TimeInterval = 20

    func testScreenTour() throws {
        try XCTSkipUnless(FakeServer.isListening(on: FakeServer.screenTourPort), FakeServer.screenTourSkipReason)
        continueAfterFailure = true
        app = XCUIApplication()
        app.launchArguments = ["-defaultUsername", "TourGuest", "-rememberedSelfMute", "NO", "-rememberedSelfDeaf", "NO", "-appearance", "dark"]
        app.launch()

        XCTAssertTrue(app.navigationBars["Mutter"].waitForExistence(timeout: 10))
        settle(seconds: 2)
        capture("01-home-empty")

        tapRequiredElement(app.buttons["Settings"])
        if app.navigationBars["Settings"].waitForExistence(timeout: 5) {
            settle()
            capture("02-settings-top")
            app.swipeUp()
            settle()
            capture("03-settings-middle")
            app.swipeUp()
            app.swipeUp()
            settle()
            capture("04-settings-bottom")
            tapRequiredElement(app.buttons["Done"].firstMatch)
        }

        tapRequiredElement(app.buttons["Public servers"])
        if app.navigationBars["Public servers"].waitForExistence(timeout: 5) {
            settle(seconds: 3)
            capture("05-public-servers")
            tapRequiredElement(app.buttons["Close"])
        }

        tapRequiredElement(app.buttons["Add"])
        settle()
        capture("06-add-menu")
        tapRequiredElement(app.buttons["Add server"].firstMatch)
        if app.navigationBars["Add server"].waitForExistence(timeout: 5) {
            settle()
            capture("07-add-server")
            tapRequiredElement(app.buttons["Cancel"])
        }

        XCTAssertTrue(connectThroughQuickConnect())
        settle(seconds: 4)
        capture("10-channels")

        tapRequiredElement(app.staticTexts["Lounge"].firstMatch)
        settle()
        capture("11-channel-sheet")
        dismissSheet()

        tapRequiredElement(app.staticTexts["Avery"].firstMatch)
        settle()
        capture("12-user-sheet")
        dismissSheet()

        tapRequiredElement(app.buttons["tab-chat"])
        let composer = app.descendants(matching: .any)["chat-composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        _ = app.staticTexts["Hey, welcome in! Voice is working on my side."].waitForExistence(timeout: 5)
        settle()
        capture("13-chat")
        composer.tap()
        composer.typeText("Thanks! Joining in a sec.")
        capture("14-chat-typing")
        tapRequiredElement(app.buttons["chat-send"])
        settle()
        let transcript = app.descendants(matching: .any)["chat-transcript"].firstMatch
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        settle()
        capture("15-chat-after-send")

        tapRequiredElement(app.buttons["tab-server"])
        settle()
        capture("16-server-info")

        tapRequiredElement(app.buttons["tab-channels"])
        tapRequiredElement(app.buttons["Mute"].firstMatch)
        settle()
        capture("17-voice-muted")
        tapRequiredElement(app.buttons["Unmute"].firstMatch)

        let moreMenu = app.buttons["More"].firstMatch
        if moreMenu.waitForExistence(timeout: 3) {
            moreMenu.tap()
            settle()
            capture("18-voice-menu")
            let whisper = app.buttons["Whisper or shout…"].firstMatch
            if whisper.waitForExistence(timeout: 3) {
                whisper.tap()
                settle()
                capture("19-whisper-targets")
                tapRequiredElement(app.buttons["Cancel"].firstMatch)
            }
        }

        tapRequiredElement(app.buttons["Join Lounge"].firstMatch)
        settle(seconds: 2)
        capture("20-channels-after-join")

        tapRequiredElement(app.buttons["Back to servers"])
        settle(seconds: 2)
        capture("21-home-connected")
    }

    private func connectThroughQuickConnect() -> Bool {
        for attempt in 1...Self.connectAttemptLimit {
            print("screen tour: connect attempt \(attempt) of \(Self.connectAttemptLimit)")
            startQuickConnect(capturingForm: attempt == 1)
            if waitForConnectedSession(seconds: Self.connectAttemptSeconds) {
                print("screen tour: connected on attempt \(attempt)")
                return true
            }
            print("screen tour: attempt \(attempt) timed out, \(connectionStatusSummary())")
            attachScreenshot(of: app, named: "connect-attempt-\(attempt)-timed-out")
            guard leaveStalledSession() else { return false }
        }
        return false
    }

    private func startQuickConnect(capturingForm: Bool) {
        XCTAssertTrue(app.navigationBars["Mutter"].waitForExistence(timeout: 10))
        tapRequiredElement(app.buttons["Add"])
        tapRequiredElement(app.buttons["Quick connect"])
        let address = app.textFields["host or host:port"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        if let existingAddress = address.value as? String, !existingAddress.isEmpty, existingAddress != address.placeholderValue {
            address.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existingAddress.count))
        }
        address.typeText("\(FakeServer.host):\(FakeServer.screenTourPort)")
        if capturingForm { capture("08-quick-connect") }
        tapRequiredElement(app.buttons["Connect"])
    }

    private func connectionStatusSummary() -> String {
        let alertTitles = app.alerts.allElementsBoundByIndex.map(\.label)
        return "connecting: \(app.staticTexts["Connecting…"].exists), trust prompt: \(app.buttons["Trust & connect"].exists), alerts: \(alertTitles)"
    }

    private func leaveStalledSession() -> Bool {
        let homeAddButton = app.buttons["Add"].firstMatch
        let deadline = Date().addingTimeInterval(Self.leaveSessionSeconds)
        while Date() < deadline {
            dismissUnsignedBuildStorageAlert()
            let declineTrustButton = app.buttons["Cancel"].firstMatch
            if app.buttons["Trust & connect"].exists && declineTrustButton.exists && declineTrustButton.isHittable {
                declineTrustButton.tap()
                settle()
                continue
            }
            let connectionAlertButton = app.alerts.buttons["OK"].firstMatch
            if connectionAlertButton.exists && connectionAlertButton.isHittable {
                connectionAlertButton.tap()
                settle()
                continue
            }
            if app.navigationBars["Mutter"].exists && homeAddButton.exists && homeAddButton.isHittable { return true }
            let leaveButton = app.buttons["Leave"].firstMatch
            let backButton = app.buttons["Back to servers"].firstMatch
            if leaveButton.exists && leaveButton.isHittable {
                leaveButton.tap()
            } else if backButton.exists && backButton.isHittable {
                backButton.tap()
            }
            settle()
        }
        print("screen tour: home screen not reachable after leaving, \(connectionStatusSummary())")
        return false
    }

    private func waitForConnectedSession(seconds: TimeInterval) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let trustButton = app.buttons["Trust & connect"]
        let peerInRoster = app.staticTexts["Avery"]
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if trustButton.exists && trustButton.isHittable {
                if !trustPromptCaptured {
                    settle()
                    capture("09-certificate-trust")
                    trustPromptCaptured = true
                }
                trustButton.tap()
            }
            for answer in ["Allow", "OK"] where springboard.buttons[answer].exists {
                springboard.buttons[answer].tap()
            }
            dismissUnsignedBuildStorageAlert()
            if peerInRoster.exists && app.buttons["tab-chat"].isHittable { return true }
            settle(seconds: 0.5)
        }
        return false
    }

    private func dismissUnsignedBuildStorageAlert() {
        let storageAlertButton = app.alerts["Couldn't save credentials"].buttons["OK"]
        if storageAlertButton.exists && storageAlertButton.isHittable {
            storageAlertButton.tap()
            settle()
        }
    }

    private func tapRequiredElement(_ element: XCUIElement) {
        dismissUnsignedBuildStorageAlert()
        let target = element.firstMatch
        if target.waitForExistence(timeout: 5) && target.isHittable {
            target.tap()
        } else {
            XCTFail("Missing \(target)")
        }
    }

    private func capture(_ name: String) {
        dismissUnsignedBuildStorageAlert()
        attachScreenshot(of: app, named: name)
    }

    private func settle(seconds: TimeInterval = 1) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    private func dismissSheet() {
        let sheetDragStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55))
        for _ in 0..<3 where !app.buttons["tab-chat"].isHittable {
            let sheetGrabber = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08))
            if app.buttons["Done"].exists {
                tapRequiredElement(app.buttons["Done"].firstMatch)
            } else {
                sheetDragStart.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1.0)))
                if !app.buttons["tab-chat"].isHittable {
                    sheetGrabber.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1.0)))
                }
            }
            settle()
        }
    }
}
