import MumbleProtocol
import XCTest
@testable import MumbleClient

@MainActor
final class ListeningTests: XCTestCase {
    private final class Sink: VoiceSink {
        var volumes: [UInt32: Float] = [:]
        func receiveAudio(_ packet: AudioPacket) {}
        func setVolume(_ volume: Float, for session: UInt32) { volumes[session] = volume }
        func voiceStreamsDidReset() { volumes = [:] }
    }

    private func arrival(_ session: UInt32, _ name: String) -> UserStateMessage {
        var state = UserStateMessage()
        state.session = session
        state.name = name
        return state
    }

    private func user(_ session: UInt32, in client: MumbleClient, when ready: (User) -> Bool = { _ in true }) async throws -> User {
        for _ in 0..<100 {
            if let user = client.session.users[session], ready(user) { return user }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        return try XCTUnwrap(client.session.users[session])
    }

    func testMuteAndVolumeFollowTheNameToANewSession() async throws {
        let client = MumbleClient()
        let sink = Sink()
        client.voiceSink = sink
        client.applyUserState(arrival(5, "Alice"))
        client.setLocalMute(session: 5, muted: true)
        client.setLocalVolume(session: 5, volume: 0.25)
        _ = try await user(5, in: client) { $0.localVolume == 0.25 }

        client.applyUserState(arrival(9, "Alice"))
        client.applyUserState(arrival(10, "Bob"))
        let alice = try await user(9, in: client)
        let bob = try await user(10, in: client)
        XCTAssertTrue(alice.isLocallyMuted)
        XCTAssertEqual(alice.localVolume, 0.25)
        XCTAssertFalse(bob.isLocallyMuted)
        XCTAssertEqual(sink.volumes, [5: 0.25, 9: 0.25, 10: 1])
    }

    func testPrivateRecipientRejectsAReplacementGuestEvenWithTheSameNameAndNumber() {
        var guest = User(session: 5, name: "Guest")
        guest.arrivalNumber = 1
        let anonymous = Recipient(guest)
        guest.hash = "first"
        let selected = Recipient(guest)
        guest.arrivalNumber = 2
        guest.hash = "other"
        XCTAssertFalse(selected.matches(guest))
        XCTAssertFalse(anonymous.matches(guest))
        guest.hash = "first"
        guest.session = 9
        XCTAssertTrue(selected.matches(guest))
    }

    func testAWhisperFollowsTheNameAndNeverTheNumber() {
        let client = MumbleClient()
        client.applyUserState(arrival(5, "Alice"))
        client.applyUserState(arrival(6, "Bob"))
        XCTAssertEqual(client.sessions(of: ["Alice"]), [5])

        let restarted = MumbleClient()
        restarted.applyUserState(arrival(5, "Bob"))
        XCTAssertEqual(restarted.sessions(of: ["Alice"]), [], "Bob has her number now")
        restarted.applyUserState(arrival(6, "Alice"))
        XCTAssertEqual(restarted.sessions(of: ["Alice"]), [6])
    }
}
