import XCTest
import UIKit

final class ShareFitTests: TourTestCase {
    private let shareTourPort: UInt16 = 64742
    private let sharedAspectRatio: CGFloat = 16.0 / 9.0
    private let cornerMarkerMinimumPixels = 60

    func testSharedScreenFitsEntirelyInPortraitAndLandscape() throws {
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
        let video = requiredElement("share-video")
        settle(seconds: 15)
        continueAfterFailure = true

        capture("01-fit-portrait")
        assertVideoFitsOnScreen(video, orientation: "portrait")
        assertAllCornersVisible()

        XCUIDevice.shared.orientation = .landscapeLeft
        settle(seconds: 4)
        capture("02-fit-landscape")
        assertVideoFitsOnScreen(video, orientation: "landscape")
        XCUIDevice.shared.orientation = .portrait
        settle(seconds: 2)
    }

    private func assertVideoFitsOnScreen(_ video: XCUIElement, orientation: String) {
        let screen = app.windows.firstMatch.frame
        let frame = video.frame
        print("share fit \(orientation): video \(frame) in window \(screen)")
        let tolerance: CGFloat = 1
        XCTAssertGreaterThanOrEqual(frame.minX, screen.minX - tolerance, "The shared screen runs off the left edge in \(orientation)")
        XCTAssertGreaterThanOrEqual(frame.minY, screen.minY - tolerance, "The shared screen runs off the top edge in \(orientation)")
        XCTAssertLessThanOrEqual(frame.maxX, screen.maxX + tolerance, "The shared screen runs off the right edge in \(orientation)")
        XCTAssertLessThanOrEqual(frame.maxY, screen.maxY + tolerance, "The shared screen runs off the bottom edge in \(orientation)")
        guard frame.height > 0 else {
            XCTFail("The shared screen has no height in \(orientation)")
            return
        }
        XCTAssertEqual(frame.width / frame.height, sharedAspectRatio, accuracy: 0.03, "The shared screen is not shown at its own aspect ratio in \(orientation)")
        let touchesBothSides = abs(frame.width - screen.width) <= 2
        let touchesTopAndBottom = abs(frame.height - screen.height) <= 2
        XCTAssertTrue(touchesBothSides || touchesTopAndBottom, "The shared screen is smaller than the screen allows in \(orientation)")
    }

    private func assertAllCornersVisible() {
        let counts = CornerMarkerCounter.count(in: XCUIScreen.main.screenshot().image)
        print("share fit portrait corners: \(counts)")
        for corner in CornerMarker.allCases {
            XCTAssertGreaterThan(counts[corner] ?? 0, cornerMarkerMinimumPixels, "The \(corner.rawValue) corner of the shared screen is not visible")
        }
    }

    private func requiredElement(_ identifier: String) -> XCUIElement {
        dismissUnsignedBuildStorageAlert()
        let element = app.descendants(matching: .any)[identifier].firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 45), "Missing required share element \(identifier)")
        return element
    }
}

enum CornerMarker: String, CaseIterable {
    case topLeft = "top left"
    case topRight = "top right"
    case bottomLeft = "bottom left"
    case bottomRight = "bottom right"

    static func matching(red: Int, green: Int, blue: Int) -> CornerMarker? {
        let high = 190
        let low = 90
        if red > high && green < low && blue > high { return .topLeft }
        if red > high && green > high && blue < low { return .topRight }
        if red < low && green > high && blue > high { return .bottomLeft }
        if red < low && green > high && blue < low { return .bottomRight }
        return nil
    }
}

enum CornerMarkerCounter {
    static func count(in image: UIImage) -> [CornerMarker: Int] {
        guard let cgImage = image.cgImage else { return [:] }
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
        guard drawn else { return [:] }
        var counts: [CornerMarker: Int] = [:]
        for row in stride(from: 0, to: height, by: 2) {
            for column in stride(from: 0, to: width, by: 2) {
                let offset = row * bytesPerRow + column * 4
                if let corner = CornerMarker.matching(red: Int(pixels[offset]), green: Int(pixels[offset + 1]), blue: Int(pixels[offset + 2])) {
                    counts[corner, default: 0] += 1
                }
            }
        }
        return counts
    }
}
