import XCTest

final class ScreenTourTests: XCTestCase {
    private var app: XCUIApplication!

    func testScreenTour() throws {
        try XCTSkipUnless(FakeServer.isListening(), FakeServer.skipReason)
        continueAfterFailure = true
        app = XCUIApplication()
        app.launchArguments = ["-defaultUsername", "TourGuest", "-rememberedSelfMute", "NO", "-rememberedSelfDeaf", "NO", "-appearance", "dark"]
        app.launch()

        XCTAssertTrue(app.navigationBars["Mutter"].waitForExistence(timeout: 10))
        settle(seconds: 2)
        capture("01-home-empty")

        tapIfPresent(app.buttons["Settings"])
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
            tapIfPresent(app.buttons["Done"].firstMatch)
        }

        tapIfPresent(app.buttons["Public servers"])
        if app.navigationBars["Public servers"].waitForExistence(timeout: 5) {
            settle(seconds: 3)
            capture("05-public-servers")
            tapIfPresent(app.buttons["Close"])
        }

        tapIfPresent(app.buttons["Add"])
        settle()
        capture("06-add-menu")
        tapIfPresent(app.buttons["Add server"].firstMatch)
        if app.navigationBars["Add server"].waitForExistence(timeout: 5) {
            settle()
            capture("07-add-server")
            tapIfPresent(app.buttons["Cancel"])
        }

        tapIfPresent(app.buttons["Add"])
        tapIfPresent(app.buttons["Quick connect"])
        let address = app.textFields["host or host:port"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        address.typeText("\(FakeServer.host):\(FakeServer.port)")
        capture("08-quick-connect")
        tapIfPresent(app.buttons["Connect"])

        let trust = app.buttons["Trust & connect"]
        if trust.waitForExistence(timeout: 10) {
            settle()
            capture("09-certificate-trust")
            trust.tap()
        }
        XCTAssertTrue(waitForSession(app.buttons["tab-chat"]))
        settle(seconds: 4)
        capture("10-channels")

        tapIfPresent(app.staticTexts["Lounge"].firstMatch)
        settle()
        capture("11-channel-sheet")
        dismissSheet()

        tapIfPresent(app.staticTexts["Avery"].firstMatch)
        settle()
        capture("12-user-sheet")
        dismissSheet()

        tapIfPresent(app.buttons["tab-chat"])
        let composer = app.descendants(matching: .any)["chat-composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        _ = app.staticTexts["Hey, welcome in! Voice is working on my side."].waitForExistence(timeout: 5)
        settle()
        capture("13-chat")
        composer.tap()
        composer.typeText("Thanks! Joining in a sec.")
        capture("14-chat-typing")
        tapIfPresent(app.buttons["chat-send"])
        settle()
        let transcript = app.descendants(matching: .any)["chat-transcript"].firstMatch
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        settle()
        capture("15-chat-after-send")

        tapIfPresent(app.buttons["tab-server"])
        settle()
        capture("16-server-info")

        tapIfPresent(app.buttons["tab-channels"])
        tapIfPresent(app.buttons["Mute"].firstMatch)
        settle()
        capture("17-voice-muted")
        tapIfPresent(app.buttons["Unmute"].firstMatch)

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
                tapIfPresent(app.buttons["Cancel"].firstMatch)
            }
        }

        tapIfPresent(app.buttons["Join Lounge"].firstMatch)
        settle(seconds: 2)
        capture("20-channels-after-join")

        tapIfPresent(app.buttons["Back to servers"])
        settle(seconds: 2)
        capture("21-home-connected")
    }

    private func dismissUnsignedBuildStorageAlert() {
        let storageAlert = app.alerts["Couldn't save credentials"]
        if storageAlert.exists {
            storageAlert.buttons["OK"].tap()
            settle()
        }
    }

    private func tapIfPresent(_ element: XCUIElement) {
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
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55))
        for _ in 0..<3 where !app.buttons["tab-chat"].isHittable {
            let sheetGrabber = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08))
            if app.buttons["Done"].exists {
                tapIfPresent(app.buttons["Done"].firstMatch)
            } else {
                top.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1.0)))
                if !app.buttons["tab-chat"].isHittable {
                    sheetGrabber.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1.0)))
                }
            }
            settle()
        }
    }
}
