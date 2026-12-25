import XCTest
@testable import MumbleClient

final class ServerPaceTests: XCTestCase {
    /// Mumble's own rule. It takes five at once and gives one back for each whole second.
    private struct Server {
        var taken = 0
        var since: TimeInterval = 0

        mutating func takes(at now: TimeInterval) -> Bool {
            let regained = Int(now - since)
            if regained > 0 {
                since = now
                taken = max(0, taken - regained)
            }
            guard taken < 5 else { return false }
            taken += 1
            return true
        }
    }

    func testTheServerTakesAllThatThePaceLetsThrough() {
        for pause in [0.1, 0.7, 0.9, 1, 1.5] {
            var pace = ServerPace(now: 0)
            var server = Server()
            for number in 1...100 where pace.spend(keeping: 1, now: Double(number) * pause) {
                XCTAssertTrue(server.takes(at: Double(number) * pause), "text \(number) of one each \(pause) s")
            }
        }
    }

    func testABurstOfTextsLeavesOneForAMuteChange() {
        var pace = ServerPace(now: 0)
        XCTAssertEqual((1...10).filter { _ in pace.spend(keeping: 1, now: 0) }.count, 4)
        XCTAssertTrue(pace.spend(now: 0))
        XCTAssertFalse(pace.spend(now: 0))
        XCTAssertEqual(pace.left(now: ServerPace.interval), 1)
    }
}
