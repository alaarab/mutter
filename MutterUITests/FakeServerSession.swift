import XCTest
import Network

enum FakeServer {
    static let host = "127.0.0.1"
    static let port: UInt16 = 64740
    static let skipReason = "Start node web/test/fake-server.mjs on port \(port) on the test machine to run this test"

    static let screenTourPort: UInt16 = 64741
    static let screenTourSkipReason = "Start node scripts/screen-tour-server.mjs \(screenTourPort) on the test machine to run the screen tour"

    static func isListening(on probedPort: UInt16 = port) -> Bool {
        let connection = NWConnection(
            host: NWEndpoint.Host(host),
            port: NWEndpoint.Port(rawValue: probedPort)!,
            using: .tcp
        )
        let finished = DispatchSemaphore(value: 0)
        var listening = false
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                listening = true
                finished.signal()
            case .failed, .waiting:
                finished.signal()
            default:
                break
            }
        }
        connection.start(queue: DispatchQueue(label: "mutter.uitest.probe"))
        _ = finished.wait(timeout: .now() + 2)
        connection.cancel()
        return listening
    }
}

extension XCTestCase {
    func launchConnectedToFakeServer(usernamePrefix: String, arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = arguments + ["-defaultUsername", "\(usernamePrefix)\(Int.random(in: 1000...9999))", "-rememberedSelfMute", "NO", "-rememberedSelfDeaf", "NO"]
        app.launch()

        app.buttons["Add"].tap()
        app.buttons["Quick connect"].tap()
        let address = app.textFields["host or host:port"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        address.typeText("\(FakeServer.host):\(FakeServer.port)")
        app.buttons["Connect"].tap()
        let trust = app.buttons["Trust & connect"]
        if trust.waitForExistence(timeout: 10) { trust.tap() }
        XCTAssertTrue(waitForSession(app.buttons["tab-chat"]))
        return app
    }

    func waitForSession(_ chatTab: XCUIElement) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            for answer in ["Allow", "OK"] where springboard.buttons[answer].exists {
                springboard.buttons[answer].tap()
            }
            if chatTab.exists && chatTab.isHittable { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return false
    }

    func attachScreenshot(of app: XCUIApplication, named name: String) {
        let screenshotTimeoutTolerance = XCTExpectedFailure.Options()
        screenshotTimeoutTolerance.isStrict = false
        screenshotTimeoutTolerance.issueMatcher = { issue in
            issue.compactDescription.localizedCaseInsensitiveContains("Timed out while requesting screenshot")
        }
        let screenshot = XCTExpectFailure("The CI simulator sometimes times out taking a screenshot", options: screenshotTimeoutTolerance) {
            app.screenshot()
        }
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
