import XCTest

final class ShareTourTests: TourTestCase {
    private let shareTourPort: UInt16 = 64742

    func testShareTour() throws {
        try XCTSkipUnless(
            FakeServer.isListening(on: shareTourPort),
            "Start node scripts/share-tour-sharers.mjs \(shareTourPort) on the test machine to run the share tour"
        )
        continueAfterFailure = false
        launchTour()
        XCTAssertTrue(
            connectThroughQuickConnect(port: shareTourPort, captureConnectionSteps: false),
            "Could not join the share tour and find Avery in the roster"
        )

        let banner = requiredElement("share-banner")
        settle(seconds: 4)
        let watchButton = requiredElement("watch-shares")
        capture("01-share-banner")

        watchButton.tap()
        let viewer = requiredElement("share-viewer")
        let thumbnail = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier IN %@", ["share-thumbnail-Riley", "share-thumbnail-Noor"])
        ).firstMatch
        XCTAssertTrue(
            thumbnail.waitForExistence(timeout: 45),
            "Expected share-thumbnail-Riley or share-thumbnail-Noor beside the spotlight"
        )
        let zoomSurface = requiredElement("share-zoom")
        settle(seconds: 12)
        capture("02-viewer-spotlight")

        zoomSurface.pinch(withScale: 3, velocity: 2)
        let fitButton = requiredElement("share-fit")
        settle()
        capture("03-viewer-zoomed")

        zoomSurface.swipeLeft()
        settle()
        capture("04-viewer-panned")

        fitButton.tap()
        waitForFit(fitButton)
        capture("05-viewer-fit")

        zoomSurface.doubleTap()
        XCTAssertTrue(fitButton.waitForExistence(timeout: 10), "Expected share-fit after double-tapping to zoom")
        settle()
        capture("06-viewer-double-tap")
        zoomSurface.doubleTap()
        waitForFit(fitButton)

        let nextThumbnail = thumbnail.identifier == "share-thumbnail-Noor" ? "share-thumbnail-Riley" : "share-thumbnail-Noor"
        thumbnail.tap()
        _ = requiredElement(nextThumbnail)
        settle(seconds: 2)
        capture("07-viewer-switched")

        XCUIDevice.shared.orientation = .landscapeLeft
        settle(seconds: 2)
        XCTAssertGreaterThan(viewer.frame.width, viewer.frame.height, "Expected the share viewer to rotate to landscape")
        capture("08-viewer-landscape")
        XCUIDevice.shared.orientation = .portrait
        settle(seconds: 2)

        requiredElement("share-close").tap()
        XCTAssertTrue(viewer.waitForNonExistence(timeout: 15), "share-viewer remained open after tapping share-close")
        XCTAssertTrue(banner.waitForExistence(timeout: 15), "Expected share-banner back in the session")
        settle()
        capture("09-after-close")
    }

    private func requiredElement(_ identifier: String) -> XCUIElement {
        dismissUnsignedBuildStorageAlert()
        let element = app.descendants(matching: .any)[identifier].firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 45), "Missing required share tour element \(identifier)")
        return element
    }

    private func waitForFit(_ fitButton: XCUIElement) {
        XCTAssertTrue(fitButton.waitForNonExistence(timeout: 10), "Expected share-fit to disappear when the video fits")
        settle()
    }
}
