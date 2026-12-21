import XCTest
import UIKit

final class ShareFitTests: TourTestCase {
    private let shareTourPort: UInt16 = 64742
    private let edgeMarkerMinimumPixels = 400

    func testSharedScreenFitsWithBothEdgesVisible() throws {
        try XCTSkipUnless(
            FakeServer.isListening(on: shareTourPort),
            "Start node scripts/share-tour-sharers.mjs \(shareTourPort) on the test machine to run the share fit check"
        )
        continueAfterFailure = false
        launchTour()
        XCTAssertTrue(
            connectThroughQuickConnect(port: shareTourPort, captureConnectionSteps: false),
            "Could not join the share tour and find Avery in the roster"
        )
        let watchButton = requiredElement("watch-shares")
        settle(seconds: 2)
        watchButton.tap()
        _ = requiredElement("share-video")
        settle(seconds: 15)
        continueAfterFailure = true

        capture("01-fit-portrait")
        assertBothEdgeMarkersVisible(orientation: "portrait")

        XCUIDevice.shared.orientation = .landscapeLeft
        settle(seconds: 4)
        capture("02-fit-landscape")
        assertBothEdgeMarkersVisible(orientation: "landscape")
        XCUIDevice.shared.orientation = .portrait
        settle(seconds: 2)
    }

    private func assertBothEdgeMarkersVisible(orientation: String) {
        let counts = EdgeMarkerCounter.count(in: XCUIScreen.main.screenshot().image)
        print("share fit \(orientation): top marker pixels \(counts.top), bottom marker pixels \(counts.bottom)")
        XCTAssertGreaterThan(counts.top, edgeMarkerMinimumPixels, "The top edge of the shared screen is not visible in \(orientation)")
        XCTAssertGreaterThan(counts.bottom, edgeMarkerMinimumPixels, "The bottom edge of the shared screen is cut off in \(orientation)")
    }

    private func requiredElement(_ identifier: String) -> XCUIElement {
        dismissUnsignedBuildStorageAlert()
        let element = app.descendants(matching: .any)[identifier].firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 45), "Missing required share element \(identifier)")
        return element
    }
}

enum EdgeMarkerCounter {
    static func count(in image: UIImage) -> (top: Int, bottom: Int) {
        guard let cgImage = image.cgImage else { return (0, 0) }
        let width = cgImage.width
        let height = cgImage.height
        let bytesPerRow = width * 4
        var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: bytesPerRow,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return (0, 0) }
        var topMarkerPixels = 0
        var bottomMarkerPixels = 0
        for row in stride(from: 0, to: height, by: 2) {
            for column in stride(from: 0, to: width, by: 2) {
                let offset = row * bytesPerRow + column * 4
                let red = Int(pixels[offset])
                let green = Int(pixels[offset + 1])
                let blue = Int(pixels[offset + 2])
                if red > 190 && blue > 190 && green < 90 {
                    topMarkerPixels += 1
                } else if green > 190 && red < 90 && blue < 90 {
                    bottomMarkerPixels += 1
                }
            }
        }
        return (topMarkerPixels, bottomMarkerPixels)
    }
}
