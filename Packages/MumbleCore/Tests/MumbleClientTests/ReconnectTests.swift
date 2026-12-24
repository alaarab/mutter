import MumbleProtocol
import XCTest
@testable import MumbleClient

@MainActor
final class ReconnectTests: XCTestCase {
    /// Runs in one go on the client's queue, so nothing the real network does comes in between.
    private func inOneGo<T>(_ client: MumbleClient, _ body: @escaping () -> T) async -> T {
        await withCheckedContinuation { done in
            client.queue.async { done.resume(returning: body()) }
        }
    }

    private func dropped(_ client: MumbleClient, times: Int) async {
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        await inOneGo(client) {
            var sync = ProtobufWriter()
            sync.uint32(1, 1)
            client.handleControl(.frame(ControlFrame(type: MessageType.serverSync.rawValue, payload: sync.data)))
            for _ in 0..<times { client.handleControl(.closed) }
        }
    }

    func testALostConnectionIsTriedForAsLongAsItTakesAndSaysSoOnce() async throws {
        let client = MumbleClient()
        await dropped(client, times: 20)
        for _ in 0..<100 where client.session.lastError == nil { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertTrue(client.session.state.isActive, "\(client.session.state)")
        XCTAssertEqual(client.session.notices.filter { if case .disconnected = $0 { true } else { false } }.count, 1)
        client.disconnect()
    }

    func testAReturningNetworkIsUsedAtOnceAndLeavingEndsIt() async {
        let client = MumbleClient()
        await dropped(client, times: 20)
        let (tries, attempt) = await inOneGo(client) {
            let before = client.connectionNumber
            client.networkReturned()
            let tries = client.connectionNumber - before
            client.handleControl(.closed)
            return (tries, client.reconnectAttempt)
        }
        XCTAssertEqual(tries, 1)
        XCTAssertEqual(attempt, 2, "the next delay is short again")

        client.disconnect()
        let triesAfterLeaving = await inOneGo(client) {
            let before = client.connectionNumber
            client.networkReturned()
            return client.connectionNumber - before
        }
        XCTAssertEqual(triesAfterLeaving, 0)
    }
}
