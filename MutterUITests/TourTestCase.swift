import XCTest

class TourTestCase: XCTestCase {
    var app: XCUIApplication!
    private var trustPromptCaptured = false

    private static let connectAttemptLimit = 3
    private static let connectAttemptSeconds: TimeInterval = 45
    private static let leaveSessionSeconds: TimeInterval = 20

    private static let launchAttemptLimit = 2
    private static let homeScreenSeconds: TimeInterval = 30

    func launchTour() {
        app = XCUIApplication()
        app.launchArguments = ["-defaultUsername", "TourGuest", "-rememberedSelfMute", "NO", "-rememberedSelfDeaf", "NO", "-appearance", "dark"]
        for attempt in 1...Self.launchAttemptLimit {
            app.launch()
            dismissUnsignedBuildStorageAlert()
            if app.navigationBars["Mutter"].waitForExistence(timeout: Self.homeScreenSeconds) {
                return
            }
            print("screen tour: launch attempt \(attempt) never reached the home screen")
            attachScreenshot(of: app, named: "launch-attempt-\(attempt)-stalled")
            app.terminate()
        }
    }

    func connectThroughQuickConnect(port: UInt16, captureConnectionSteps: Bool) -> Bool {
        for attempt in 1...Self.connectAttemptLimit {
            print("screen tour: connect attempt \(attempt) of \(Self.connectAttemptLimit)")
            startQuickConnect(port: port, capturingForm: captureConnectionSteps && attempt == 1)
            if waitForConnectedSession(captureTrustPrompt: captureConnectionSteps) {
                print("screen tour: connected on attempt \(attempt)")
                return true
            }
            print("screen tour: attempt \(attempt) timed out, \(connectionStatusSummary())")
            attachScreenshot(of: app, named: "connect-attempt-\(attempt)-timed-out")
            guard leaveStalledSession() else {
                return false
            }
        }
        return false
    }

    private func startQuickConnect(port: UInt16, capturingForm: Bool) {
        XCTAssertTrue(app.navigationBars["Mutter"].waitForExistence(timeout: 10))
        tapRequiredElement(app.buttons["Add"])
        tapRequiredElement(app.buttons["Quick connect"])
        let address = app.textFields["host or host:port"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        if let existingAddress = address.value as? String, !existingAddress.isEmpty, existingAddress != address.placeholderValue {
            address.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existingAddress.count))
        }
        address.typeText("\(FakeServer.host):\(port)")
        if capturingForm {
            capture("08-quick-connect")
        }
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
            if app.navigationBars["Mutter"].exists && homeAddButton.exists && homeAddButton.isHittable {
                return true
            }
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

    private func waitForConnectedSession(captureTrustPrompt: Bool) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let trustButton = app.buttons["Trust & connect"]
        let peerInRoster = app.staticTexts["Avery"]
        let deadline = Date().addingTimeInterval(Self.connectAttemptSeconds)
        while Date() < deadline {
            if trustButton.exists && trustButton.isHittable {
                if captureTrustPrompt && !trustPromptCaptured {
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
            if peerInRoster.exists && app.buttons["tab-chat"].isHittable {
                return true
            }
            settle(seconds: 0.5)
        }
        return false
    }

    func dismissUnsignedBuildStorageAlert() {
        let storageAlertButton = app.alerts["Couldn't save credentials"].buttons["OK"]
        if storageAlertButton.exists && storageAlertButton.isHittable {
            storageAlertButton.tap()
            settle()
        }
    }

    func tapRequiredElement(_ element: XCUIElement) {
        dismissUnsignedBuildStorageAlert()
        let target = element.firstMatch
        if target.waitForExistence(timeout: 5) && target.isHittable {
            target.tap()
        } else {
            XCTFail("Missing \(target)")
        }
    }

    func capture(_ name: String) {
        dismissUnsignedBuildStorageAlert()
        attachScreenshot(of: app, named: name)
    }

    func settle(seconds: TimeInterval = 1) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }
}
