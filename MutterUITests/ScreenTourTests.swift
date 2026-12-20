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
        capture("01-home-empty")

        app.buttons["Settings"].tap()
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
            app.buttons["Done"].firstMatch.tap()
        }

        app.buttons["Public servers"].tap()
        if app.navigationBars["Public servers"].waitForExistence(timeout: 5) {
            settle(seconds: 3)
            capture("05-public-servers")
            app.buttons["Close"].tap()
        }

        app.buttons["Add"].tap()
        settle()
        capture("06-add-menu")
        app.buttons["Add server"].tap()
        if app.navigationBars["Add server"].waitForExistence(timeout: 5) {
            settle()
            capture("07-add-server")
            app.buttons["Cancel"].tap()
        }

        app.buttons["Add"].tap()
        app.buttons["Quick connect"].tap()
        let address = app.textFields["host or host:port"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        address.typeText("\(FakeServer.host):\(FakeServer.port)")
        capture("08-quick-connect")
        app.buttons["Connect"].tap()

        let trust = app.buttons["Trust & connect"]
        if trust.waitForExistence(timeout: 10) {
            settle()
            capture("09-certificate-trust")
            trust.tap()
        }
        XCTAssertTrue(waitForSession(app.buttons["tab-chat"]))
        settle(seconds: 4)
        capture("10-channels")

        app.staticTexts["Lounge"].firstMatch.tap()
        settle()
        capture("11-channel-sheet")
        dismissSheet()

        app.staticTexts["Avery"].firstMatch.tap()
        settle()
        capture("12-user-sheet")
        dismissSheet()

        app.buttons["tab-chat"].tap()
        let composer = app.descendants(matching: .any)["chat-composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        _ = app.staticTexts["Hey, welcome in! Voice is working on my side."].waitForExistence(timeout: 5)
        settle()
        capture("13-chat")
        composer.tap()
        composer.typeText("Thanks! Joining in a sec.")
        capture("14-chat-typing")
        app.buttons["chat-send"].tap()
        settle()
        app.descendants(matching: .any)["chat-transcript"].firstMatch.swipeDown()
        settle()
        capture("15-chat-after-send")

        app.buttons["tab-server"].tap()
        settle()
        capture("16-server-info")

        app.buttons["tab-channels"].tap()
        app.buttons["Mute"].firstMatch.tap()
        settle()
        capture("17-voice-muted")
        app.buttons["Unmute"].firstMatch.tap()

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
                app.buttons["Cancel"].firstMatch.tap()
            }
        }

        app.buttons["Join Lounge"].firstMatch.tap()
        settle(seconds: 2)
        capture("20-channels-after-join")

        app.buttons["Back to servers"].tap()
        settle(seconds: 2)
        capture("21-home-connected")
    }

    private func capture(_ name: String) {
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
                app.buttons["Done"].firstMatch.tap()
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
