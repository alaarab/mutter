#if os(iOS) && !SWIFT_PACKAGE
import MumbleProtocol
import XCTest
@testable import MumbleClient

@MainActor
final class ShareMembershipTests: XCTestCase {
    private func drainRoster() async {
        let drained = expectation(description: "Roster changes applied")
        DispatchQueue.main.async { drained.fulfill() }
        await fulfillment(of: [drained], timeout: 1)
    }

    func testMovingTheSharerStopsCaptureBeforeAnnouncingInTheDestination() async throws {
        for actor in [UInt32(7), 8] {
            let host = Participant(7)
            try host.start()
            host.move(7, to: 4, by: actor)
            await drainRoster()
            host.requestOffer(for: 8)
            await drainRoster()
            XCTAssertNil(host.audience)
            XCTAssertEqual(host.messages[1], [.announce, .stop])
            XCTAssertNil(host.messages[8])
        }
    }

    func testQueuedAnnouncementSkipsTheDepartedViewerButReachesTheOtherMember() async throws {
        let host = Participant(7)
        host.client.session.users[9] = User(session: 9, name: "Member")
        for _ in 0..<12 { host.model.sender.send(.leave("other"), to: [9]) }
        try host.start()
        XCTAssertNil(host.messages[1])
        host.move(1, to: 4, by: 8)
        host.move(1, to: 0, by: 8)
        await drainRoster()
        host.now.addTimeInterval(2)
        host.model.sender.drain()
        XCTAssertEqual(host.messages[1], [.stop, .announce])
        XCTAssertEqual(host.messages[9]?.filter { $0 == .announce }, [.announce])
    }

    func testViewerLeavingAndReturningBetweenTicksClosesBothSidesAndAnnouncesOnce() async throws {
        let host = Participant(7)
        let viewer = Participant(1)
        try host.start()
        let watch = try viewer.watch()
        let offered = expectation(description: "Peer opened")
        host.audience?.watch(1) {
            host.peers.insert(1)
            offered.fulfill()
        }
        await fulfillment(of: [offered], timeout: 1)
        XCTAssertEqual(host.peers, [1])
        XCTAssertNotNil(watch.deadline)

        for participant in [host, viewer] {
            participant.move(1, to: 4, by: 8)
            participant.move(1, to: 0, by: 8)
        }
        await drainRoster()
        XCTAssertTrue(host.peers.isEmpty)
        XCTAssertNil(watch.deadline)
        XCTAssertFalse(viewer.model.isWatching)
        XCTAssertTrue(viewer.model.availableShares.isEmpty)
        host.audience?.followMembership()
        XCTAssertEqual(host.messages[1], [.announce, .stop, .announce])
        XCTAssertNil(host.messages[8])
    }

    func testSharerMovingClosesTheViewerWithoutAStop() async throws {
        let viewer = Participant(1)
        let watch = try viewer.watch()
        viewer.move(7, to: 4, by: 8)
        await drainRoster()
        XCTAssertNil(watch.deadline)
        XCTAssertTrue(viewer.model.shares.isEmpty)
        XCTAssertFalse(viewer.model.isWatching)
    }

    func testReusedSessionCannotInheritTheWatchOrBanner() throws {
        let viewer = Participant(1)
        let watch = try viewer.watch()
        let session = viewer.client.session
        session.users[7] = nil
        var replacement = User(session: 7, name: "Replacement")
        replacement.arrivalNumber = watch.share.arrivalNumber + 1
        session.users[7] = replacement
        XCTAssertNil(viewer.model.badgeSymbol(for: 7))
        XCTAssertFalse(viewer.model.canWatch(watch.share))
        XCTAssertNotEqual(viewer.model.displayName(for: watch.share), replacement.name)
        viewer.model.pruneDepartedSharers()
        XCTAssertNil(watch.deadline)
        XCTAssertTrue(viewer.model.shares.isEmpty)
        XCTAssertFalse(viewer.model.isWatching)
        viewer.model.watch(watch.share)
        XCTAssertEqual(viewer.messages[7], [.watch])
    }

    func testLeaveBeforeTheQueuedOfferCreatesNoPeer() async throws {
        let host = Participant(7)
        try host.start()
        host.requestOffer(for: 1)
        host.audience?.leave(1)
        await drainRoster()
        XCTAssertTrue(host.peers.isEmpty)
        XCTAssertEqual(host.messages[1], [.announce])
    }
}

@MainActor
private final class Participant {
    let client = MumbleClient(now: Date.init, automaticEvents: false)
    var audience: ShareAudience?
    var peers: Set<UInt32> = []
    var now = Date()
    var messages: [UInt32: [SignalKind]] = [:]
    lazy var model: ScreenShareModel = {
        let decoder = SignalReassembler()
        let sender = SignalSender(now: { [weak self] in self?.now ?? Date() }) { [weak self] recipients, data in
            guard let message = decoder.receive(from: 1, data: data) else { return }
            for recipient in recipients { self?.messages[recipient, default: []].append(message.kind) }
        }
        return ScreenShareModel(client: client, sender: sender)
    }()

    init(_ id: UInt32) {
        let session = client.session
        session.mySession = id
        session.state = .connected
        for number in [UInt32(1), 7, 8] {
            var user = User(session: number, name: "User \(number)")
            user.channelID = number == 8 ? 4 : 0
            client.users[number] = user
        }
        session.users = client.users
        session.onMembershipChange = { [weak self] in
            self?.audience?.followMembership()
            self?.model.pruneDepartedSharers()
        }
    }

    func requestOffer(for viewer: UInt32) {
        audience?.watch(viewer) {
            self.peers.insert(viewer)
            self.model.sender.send(SignalMessage(kind: .offer, id: "screen"), to: [viewer])
        }
    }

    func move(_ id: UInt32, to channel: UInt32, by actor: UInt32) {
        var state = UserStateMessage()
        state.session = id
        state.channelId = channel
        state.actor = actor
        client.applyUserState(state)
    }

    func start() throws {
        audience = try XCTUnwrap(ShareAudience(session: client.session, sender: model.sender, onMove: { [weak self] in
            self?.audience?.stop()
            self?.audience = nil
        }, closeViewer: { [weak self] in self?.peers.remove($0) }))
        audience?.start(SignalMessage(kind: .announce, id: "screen"))
    }

    func watch() throws -> ShareWatch {
        var encoder = SignalFragmenter()
        for data in try encoder.fragments(for: SignalMessage(kind: .announce, id: "screen")) {
            var plugin = PluginDataTransmissionMessage(receiverSessions: [1], dataId: RTCSignal.dataId, data: data)
            plugin.senderSession = 7
            model.handle(plugin)
        }
        model.watchAll()
        return try XCTUnwrap(model.spotlight)
    }
}
#endif
