import Foundation
import MumbleClient

@MainActor
func waitForConnection(_ client: MumbleClient, after previous: Int) async throws {
    let deadline = Date().addingTimeInterval(8)
    for _ in 0..<320 {
        if client.session.isConnected && client.session.connectionNumber > previous { return }
        if Date() >= deadline { break }
        try await Task.sleep(nanoseconds: 25_000_000)
    }
    fatalError("Timed out waiting for a connection after \(previous): \(client.session.state)")
}
