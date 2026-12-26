import MediaPlayer
import MumbleProtocol
import XCTest
@testable import MumbleClient

@MainActor
final class MediaControlTests: XCTestCase {
    func testPlayAndPauseSetMuteEvenWhenRepeated() throws {
        let center = MPRemoteCommandCenter.shared()
        let commands = RemoteCommands.bindings(center)
        for (command, expected) in [(center.pauseCommand, true), (center.playCommand, false)] {
            let action = try XCTUnwrap(commands.first { $0.0 === command }?.1)
            for initial in [true, false] {
                var muted = initial
                var pressed = initial
                for _ in 0..<2 {
                    muted = action.applying(muted: muted, deafened: false).muted
                    pressed = action.applying(pressed: pressed)
                    XCTAssertEqual(muted, expected)
                    XCTAssertEqual(pressed, !expected)
                }
            }
        }
        XCTAssertEqual(commands.first { $0.0 === center.togglePlayPauseCommand }?.1, .toggle)
    }

    func testTheHeadsetIsToldWhetherItsNextPressOpensTheMicrophone() {
        let remote = RemoteCommands()
        defer { remote.deactivate() }
        for isPlaying in [false, true] {
            remote.setNowPlaying(server: "Home", channel: "Lobby", muted: false, isPlaying: isPlaying, speakers: [])
            let info = MPNowPlayingInfoCenter.default().nowPlayingInfo
            XCTAssertEqual(info?[MPNowPlayingInfoPropertyPlaybackRate] as? Double, isPlaying ? 1 : 0)
        }
    }

    func testPausedAnnouncementBecomesWatchableOnlyInTheSameChannelAfterResume() throws {
        let fixture = try Viewer(media: .paused)
        let model = fixture.model
        let share = try XCTUnwrap(model.shares["screen"])
        XCTAssertTrue(model.availableShares.isEmpty)
        model.watch(share)
        model.watchAll()
        XCTAssertFalse(model.isWatching)
        XCTAssertTrue(fixture.sent.isEmpty)

        fixture.client.session.users[2]?.channelID = 4
        fixture.client.session.mediaState = .ready
        model.watch(share)
        XCTAssertTrue(model.availableShares.isEmpty)
        XCTAssertTrue(fixture.sent.isEmpty)
        fixture.client.session.users[2]?.channelID = 0
        XCTAssertEqual(model.availableShares, [share])
        model.watchAll()
        XCTAssertEqual(fixture.sent.map(\.kind), [.watch])
        model.reset()
    }

    func testFifthWatchWaitsForAllowanceAndUnansweredAttemptOffersFreshRetry() throws {
        let fixture = try Viewer(media: .ready)
        let model = fixture.model
        for _ in 0..<4 {
            model.watchAll()
            model.stopWatching()
        }
        model.watchAll()
        let fifth = try XCTUnwrap(model.spotlight)
        XCTAssertEqual(fixture.tags.count, 4)
        XCTAssertEqual(fifth.connectionState, "Retrying shortly…")
        fixture.advance(2.1)
        XCTAssertEqual(fixture.tags.count, 5)
        let tag = try XCTUnwrap(fixture.tags.last)
        fifth.receiveOffer(SignalMessage(kind: .offer, id: "screen", sdp: "old", watchTag: tag + 1))
        let deadline = try XCTUnwrap(fifth.deadline)
        XCTAssertLessThanOrEqual(deadline.fireDate.timeIntervalSinceNow, 25)
        deadline.fire()
        XCTAssertNotNil(fifth.error)
        XCTAssertFalse(deadline.isValid)
        XCTAssertTrue(model.spotlight === fifth)
        model.watch(fifth.share)
        let retry = try XCTUnwrap(model.spotlight)
        XCTAssertFalse(retry === fifth)
        fixture.advance(2.1)
        XCTAssertEqual(fixture.tags.count, 6)
        XCTAssertNotEqual(fixture.tags.last, tag)
        XCTAssertNil(retry.error)
        model.reset()
        XCTAssertNil(retry.deadline)
    }
}

@MainActor
private final class Viewer {
    let client = MumbleClient()
    var sent: [SignalMessage] = []
    var tags: [Int64] { sent.filter { $0.kind == .watch }.compactMap(\.watchTag) }
    private var time = Date()
    private(set) lazy var model: ScreenShareModel = {
        let decoder = SignalReassembler()
        let sender = SignalSender(now: { [weak self] in self?.time ?? Date() }) { [weak self] receivers, data in
            XCTAssertEqual(receivers, [2])
            if let message = decoder.receive(from: 1, data: data) { self?.sent.append(message) }
        }
        return ScreenShareModel(client: client, sender: sender)
    }()

    func advance(_ seconds: TimeInterval) {
        time.addTimeInterval(seconds)
        model.sender.drain()
    }

    init(media: MediaState) throws {
        let session = client.session
        session.users = [1: User(session: 1, name: "Me"), 2: User(session: 2, name: "Sam")]
        session.mySession = 1
        session.mediaState = media
        session.state = .connected
        var encoder = SignalFragmenter()
        for fragment in try encoder.fragments(for: SignalMessage(kind: .announce, id: "screen")) {
            var plugin = PluginDataTransmissionMessage(receiverSessions: [1], dataId: RTCSignal.dataId, data: fragment)
            plugin.senderSession = 2
            model.handle(plugin)
        }
    }
}
