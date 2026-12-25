import Foundation
import XCTest

/// A shared Mac can stand still for many seconds, so a slow try gets two more.
/// What is slow by itself is slow every time.
func assertFast(within limit: TimeInterval, _ name: String, file: StaticString = #filePath, line: UInt = #line, _ work: () -> Void) {
    let isFast = (0..<3).contains { _ in
        let started = Date()
        work()
        return Date().timeIntervalSince(started) < limit
    }
    XCTAssertTrue(isFast, "\(name) took over \(limit) seconds three times", file: file, line: line)
}
