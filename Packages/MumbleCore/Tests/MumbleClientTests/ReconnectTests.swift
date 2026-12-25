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

    private func dropped<T>(_ client: MumbleClient, times: Int, then body: @escaping () -> T) async -> T {
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        return await inOneGo(client) {
            var sync = ProtobufWriter()
            sync.uint32(1, 1)
            client.handleControl(.frame(ControlFrame(type: MessageType.serverSync.rawValue, payload: sync.data)))
            for _ in 0..<times { client.handleControl(.closed) }
            return body()
        }
    }

    func testALostConnectionIsTriedForAsLongAsItTakesAndSaysSoOnce() async throws {
        let client = MumbleClient()
        await dropped(client, times: 20) {}
        for _ in 0..<100 where client.session.lastError == nil { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertTrue(client.session.state.isActive, "\(client.session.state)")
        XCTAssertEqual(client.session.notices.filter { if case .disconnected = $0 { true } else { false } }.count, 1)
        client.disconnect()
    }

    func testAReturningNetworkIsUsedAtOnceAndLeavingEndsIt() async {
        let client = MumbleClient()
        // In one go, or the system's own report of the network comes in between and is used first.
        let (tries, attempt) = await dropped(client, times: 20) {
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

    private func frame(_ type: MessageType, _ write: (inout ProtobufWriter) -> Void) -> ControlConnection.Event {
        var writer = ProtobufWriter()
        write(&writer)
        return .frame(ControlFrame(type: type.rawValue, payload: writer.data))
    }

    private func channel(_ id: UInt32, _ name: String) -> ControlConnection.Event {
        frame(.channelState) { $0.uint32(1, id); $0.string(3, name) }
    }

    private func me(in channel: UInt32) -> ControlConnection.Event {
        frame(.userState) { $0.uint32(1, 1); $0.string(3, "Me"); $0.uint32(5, channel) }
    }

    /// The server lets us in, and puts us in its default channel.
    private var signIn: [ControlConnection.Event] {
        [channel(0, "Root"), channel(4, "Private"), me(in: 0), frame(.serverSync) { $0.uint32(1, 1) }]
    }

    func testDroppingAgainBeforeTheReturnIsConfirmedStillLeadsBack() async {
        let client = MumbleClient()
        let (signIn, inPrivate, inRoot) = (signIn, me(in: 4), me(in: 0))
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let lost = await inOneGo(client) {
            var lost: [String?] = []
            (signIn + [inPrivate]).forEach(client.handleControl)
            for _ in 0..<2 {
                client.handleControl(.closed)
                client.networkReturned()
                signIn.forEach(client.handleControl)
                lost.append(client.lostChannel?.name)
            }
            client.handleControl(inPrivate)
            lost.append(client.lostChannel?.name)
            client.handleControl(inRoot)
            client.handleControl(.closed)
            lost.append(client.lostChannel?.name)
            return lost
        }
        XCTAssertEqual(lost, ["Private", "Private", nil, "Root"])
        client.disconnect()
    }

    func testAShoutKeepsToItsChannelAndNotToItsNumber() async {
        let client = MumbleClient()
        let removal = frame(.channelRemove) { $0.uint32(1, 4) }
        let (signIn, renamed, another) = (signIn, channel(4, "Secret"), channel(4, "Everyone"))
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        client.setVoiceTarget(VoiceTargetID(1), channel: 4, named: "Private", links: false, children: false)
        // In one go, or the connection to nowhere fails in between and takes the channels with it.
        let reached = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            return [renamed, removal, another].reduce(into: [client.registeredTargets[VoiceTargetID(1)]?.channelId]) { reached, event in
                client.handleControl(event)
                reached.append(client.registeredTargets[VoiceTargetID(1)]?.channelId)
            }
        }
        XCTAssertEqual(reached, [4, 4, nil, nil])
        client.disconnect()
    }

    func testARefusedReturnIsNotTriedAgain() async {
        let client = MumbleClient()
        let refusal = frame(.permissionDenied) { $0.uint32(5, 9) }
        let (signIn, inPrivate) = (signIn, me(in: 4))
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let lost = await inOneGo(client) {
            (signIn + [inPrivate, .closed]).forEach(client.handleControl)
            client.networkReturned()
            signIn.forEach(client.handleControl)
            let before = client.lostChannel?.name
            client.handleControl(refusal)
            return [before, client.lostChannel?.name]
        }
        XCTAssertEqual(lost, ["Private", nil])
        client.disconnect()
    }

    func testAMessageIsNotSentAgainToAnotherChannelWithTheNumber() async {
        let client = MumbleClient()
        let removal = frame(.channelRemove) { $0.uint32(1, 4) }
        let (signIn, renamed) = (signIn, channel(4, "Secret"))
        let (another, same) = (channel(4, "Everyone"), channel(4, "Private"))
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let outcomes = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            return [nil, renamed, removal, another, removal, same].map { event in
                if let event { client.handleControl(event) }
                return client.postText(html: "for Private only", to: .channel(4), channelName: "Private")
            }
        }
        XCTAssertEqual(outcomes, [.posted, .posted, .destinationChanged, .destinationChanged, .destinationChanged, .posted])
        client.disconnect()
    }

    func testARegistrationThatIsTakenAwayIsGone() async {
        let client = MumbleClient()
        let changes = [7, UInt32.max].map { id in frame(.userState) { $0.uint32(1, 1); $0.uint32(4, id) } }
        let signIn = signIn
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let registered = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            return changes.map { change in
                client.handleControl(change)
                return client.users[1]?.isRegistered
            }
        }
        XCTAssertEqual(registered, [true, false])
        client.disconnect()
    }
}
