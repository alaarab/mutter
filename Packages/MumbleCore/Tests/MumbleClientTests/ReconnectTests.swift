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
        let signInAfterRename = [channel(0, "Root"), renamed, me(in: 0), frame(.serverSync) { $0.uint32(1, 1) }]
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        client.setVoiceTarget(VoiceTargetID(1), channel: 4, named: "Private", links: false, children: false)
        // In one go, or the connection to nowhere fails in between and takes the channels with it.
        let reached = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            var reached = [client.registeredTargets[VoiceTargetID(1)]?.channelId]
            client.handleControl(renamed)
            reached.append(client.registeredTargets[VoiceTargetID(1)]?.channelId)
            // Dropping again in the middle of signing in must not forget the earlier name.
            for events in [[signInAfterRename[0]], signInAfterRename] {
                client.handleControl(.closed)
                client.networkReturned()
                events.forEach(client.handleControl)
            }
            for event in [renamed, removal, another] {
                client.handleControl(event)
                reached.append(client.registeredTargets[VoiceTargetID(1)]?.channelId)
            }
            return reached
        }
        XCTAssertEqual(reached, [4, 4, 4, nil, nil])
        client.disconnect()
    }

    func testOnlyTheCurrentWhisperFollowsTheRosterAndReconnects() async {
        let client = MumbleClient()
        defer { client.disconnect() }
        let first = VoiceTargetID.normal.nextWhisper
        let second = first.nextWhisper
        let signIn = signIn
        let alice = frame(.userState) { $0.uint32(1, 2); $0.string(3, "Alice"); $0.uint32(4, 7) }
        let left = frame(.userRemove) { $0.uint32(1, 2) }
        let returned = frame(.userState) { $0.uint32(1, 3); $0.string(3, "Alice"); $0.uint32(4, 7) }
        client.setVoiceTarget(first, channel: 4, named: "Private", links: false, children: false)
        await inOneGo(client) {
            (signIn + [alice]).forEach(client.handleControl)
            XCTAssertEqual(client.audioRoute(for: first, connection: 0)?.target, first)
        }
        client.setVoiceTarget(second, people: ["Alice"])
        await inOneGo(client) {
            XCTAssertEqual(client.registeredTargets, [second: VoiceTargetEntry(sessions: [2])])
            XCTAssertNil(client.audioRoute(for: first, connection: 0))
            XCTAssertNil(client.audioRoute(for: second, connection: 1))
            let route = client.audioRoute(for: second, connection: 0)
            XCTAssertEqual(route?.target, second)
            XCTAssertEqual(route?.allowsUDP, true)
            client.handleControl(alice)
            XCTAssertEqual(client.audioRoute(for: second, connection: 0)?.target, second, "unchanged roster caused another registration")
            client.handleControl(left)
            XCTAssertTrue(client.registeredTargets.isEmpty)
            client.handleControl(returned)
            XCTAssertEqual(client.registeredTargets, [second: VoiceTargetEntry(sessions: [3])])
            XCTAssertEqual(client.audioRoute(for: second, connection: 0)?.target, second.nextWhisper)
            client.handleControl(.closed)
            XCTAssertTrue(client.registeredTargets.isEmpty)
            (signIn + [alice]).forEach(client.handleControl)
            XCTAssertEqual(client.registeredTargets, [second: VoiceTargetEntry(sessions: [2])])
            XCTAssertEqual(client.audioRoute(for: second, connection: 0)?.target, second)
        }
        client.clearVoiceTarget()
        await inOneGo(client) {
            ([.closed] + signIn + [alice]).forEach(client.handleControl)
            XCTAssertTrue(client.registeredTargets.isEmpty)
            XCTAssertNil(client.audioRoute(for: second, connection: 0))
        }
    }

    func testWhisperNumbersWrapWithoutReassigningLatePackets() {
        var slots = WhisperSlots()
        var id = VoiceTargetID.normal
        for number in 1...30 {
            id = id.nextWhisper
            XCTAssertEqual(id.rawValue, UInt8(number))
            XCTAssertEqual(slots.available(startingAt: id), id)
            XCTAssertTrue(slots.allowsUDP(id))
            if number == 1 { slots.sentAudio(id) }
            slots.retire(id, after: 10)
        }
        let first = id.nextWhisper
        XCTAssertEqual(first, VoiceTargetID(1))
        XCTAssertEqual(slots.available(startingAt: first), first.nextWhisper)
        slots.confirmControl(10)
        XCTAssertFalse(slots.allowsUDP(first.nextWhisper), "new UDP could overtake the clear")
        slots.confirmControl(11)
        XCTAssertTrue(slots.allowsUDP(first.nextWhisper))
        slots.sentPing(12)
        slots.confirmUDP(12)
        XCTAssertEqual(slots.available(startingAt: first), first.nextWhisper)
        for _ in 0..<30 { slots.sentAudio(.normal) }
        slots.sentPing(13)
        slots.confirmUDP(12)
        XCTAssertEqual(slots.available(startingAt: first), first.nextWhisper)
        slots.confirmUDP(13)
        XCTAssertEqual(slots.available(startingAt: first), first)
        XCTAssertTrue(slots.allowsUDP(first))
    }

    func testRapidWhispersKeepOneSafeNumberWhileAllOthersAreInFlight() {
        var slots = WhisperSlots()
        for number in 1...29 {
            let id = VoiceTargetID(UInt8(number))
            XCTAssertTrue(slots.allowsUDP(id))
            slots.sentAudio(id)
            slots.retire(id, after: 0)
        }
        XCTAssertEqual(slots.available(startingAt: VoiceTargetID(1)), VoiceTargetID(30))
        XCTAssertFalse(slots.allowsUDP(VoiceTargetID(30)))
        XCTAssertTrue(slots.allowsUDP(.normal))
    }

    func testMediaWaitsForTheRequestedChannelOrConsent() async {
        let client = MumbleClient()
        let (signIn, inPrivate, inRoot) = (signIn, me(in: 4), me(in: 0))
        let refusal = frame(.permissionDenied) { $0.uint32(5, 9) }
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let ready = await inOneGo(client) {
            (signIn + [inPrivate, .closed]).forEach(client.handleControl)
            var result: [Bool] = []
            for event in [inPrivate, refusal, inRoot] {
                client.networkReturned()
                signIn.forEach(client.handleControl)
                client.handleControl(inRoot)
                result.append(client.mediaReady)
                client.handleControl(event)
                result.append(client.mediaReady)
                client.handleControl(.closed)
            }
            return result
        }
        XCTAssertEqual(ready, [false, true, false, false, false, false])
        client.disconnect()
    }

    func testManualRetryAfterKickWaitsForTheOriginalChannel() async {
        let client = MumbleClient()
        let kick = frame(.userRemove) { $0.uint32(1, 1); $0.uint32(2, 2); $0.bool(4, false) }
        let (signIn, inPrivate) = (signIn, me(in: 4))
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let attempt = await inOneGo(client) {
            (signIn + [inPrivate, kick]).forEach(client.handleControl)
            return client.connectionNumber
        }
        client.retryConnection()
        let (retry, ready) = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            let inRoot = client.mediaReady
            client.handleControl(inPrivate)
            return (client.connectionNumber, [inRoot, client.mediaReady])
        }
        XCTAssertEqual(retry, attempt + 1)
        XCTAssertEqual(ready, [false, true])
        client.disconnect()
    }

    func testUnknownPreviousChannelDoesNotAuthorizeRoot() async {
        let client = MumbleClient()
        let (signIn, unknown) = (signIn, me(in: 99))
        let ready = await inOneGo(client) {
            (signIn + [unknown, .closed] + signIn).forEach(client.handleControl)
            return client.mediaReady
        }
        XCTAssertFalse(ready)
        client.disconnect()
    }

    func testMediaNotificationFollowsTheConnectionWithoutAView() async {
        let client = MumbleClient()
        defer { client.disconnect() }
        let (signIn, inPrivate) = (signIn, me(in: 4))
        let returned = expectation(description: "returned to Private")
        var changes: [Int?] = []
        let session = client.session
        session.onMediaChange = { [weak session] connection in
            changes.append(connection)
            if connection == 2 {
                XCTAssertEqual(changes, [1, nil, nil, 2])
                XCTAssertEqual(session?.myChannel?.id, 4)
                returned.fulfill()
            }
        }
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        await inOneGo(client) {
            (signIn + [inPrivate, .closed]).forEach(client.handleControl)
            client.networkReturned()
            (signIn + [inPrivate]).forEach(client.handleControl)
        }
        await fulfillment(of: [returned], timeout: 2)
    }

    func testPresenceStaysPausedAfterRefusalUntilResume() async throws {
        let client = MumbleClient()
        defer { client.disconnect() }
        let session = client.session
        let refusal = frame(.permissionDenied) { $0.uint32(5, 9) }
        let (signIn, inPrivate) = (signIn, me(in: 4))
        XCTAssertFalse(session.voicePresence(gateOpen: true).isTransmitting)
        let refused = expectation(description: "refusal published")
        let resumed = expectation(description: "resume published")
        var changes: [Int?] = []
        session.onMediaChange = { [weak session] connection in
            changes.append(connection)
            if session?.mediaState == .paused { refused.fulfill() }
            if changes.count > 1, connection != nil { resumed.fulfill() }
        }
        await inOneGo(client) {
            (signIn + [inPrivate, .closed] + signIn + [refusal]).forEach(client.handleControl)
            XCTAssertNil(client.audioRoute(for: .normal, connection: client.connectionNumber))
        }
        await fulfillment(of: [refused], timeout: 2)
        XCTAssertEqual(changes, [0, nil, nil, nil])
        let paused = session.voicePresence(gateOpen: true)
        XCTAssertTrue(paused.isMediaPaused)
        XCTAssertFalse(paused.isTransmitting)
        let root = try XCTUnwrap(session.myChannel)
        client.resumeMedia(in: root, connection: session.connectionNumber)
        let ready = await inOneGo(client) { client.mediaReady }
        XCTAssertTrue(ready)
        await fulfillment(of: [resumed], timeout: 2)
        XCTAssertFalse(session.voicePresence(gateOpen: true).isMediaPaused)
        XCTAssertTrue(session.voicePresence(gateOpen: true).isTransmitting)
        XCTAssertFalse(session.voicePresence(gateOpen: false).isTransmitting)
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

    func testTextsWaitForTheServersPaceAndAreNotSentWhereNobodyChose() async {
        let client = MumbleClient()
        let (signIn, removal) = (signIn, frame(.channelRemove) { $0.uint32(1, 4) })
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: ConnectionOptions(username: "Me"))
        let counts = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            var counts: [[Int]] = []
            let count = { counts.append([client.undeliveredTexts.count, client.waitingTexts.count]) }
            for _ in 0..<7 { _ = client.postText(html: "hello", to: .channel(4)) }
            count()
            Thread.sleep(forTimeInterval: ServerPace.interval + 0.05)
            client.sendWaitingTexts()
            count()
            client.handleControl(removal)
            client.sendWaitingTexts()
            count()
            return counts
        }
        XCTAssertEqual(counts, [[4, 3], [5, 2], [5, 0]])
        client.disconnect()
        for _ in 0..<100 where client.session.messages.contains(where: { $0.delivery == .sending || $0.delivery == .sent }) {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(client.session.messages.map { $0.delivery?.canRetry }, [true, true, true, true, true, false, false])
    }

    func testAMuteIsSentUntilTheServerAnswersWithIt() async {
        let client = MumbleClient()
        let (signIn, answer) = (signIn, frame(.userState) { $0.uint32(1, 1); $0.bool(9, true); $0.bool(10, false) })
        var options = ConnectionOptions(username: "Me")
        options.selfMute = true
        client.connect(to: ServerEndpoint(host: "127.0.0.1", port: 1), options: options)
        let left = await inOneGo(client) {
            signIn.forEach(client.handleControl)
            var left = [client.pace.left()]
            client.confirmSelfFlags(tries: 1)
            left.append(client.pace.left())
            client.confirmSelfFlags(tries: 0)
            client.handleControl(answer)
            client.confirmSelfFlags(tries: 1)
            left.append(client.pace.left())
            return left
        }
        XCTAssertEqual(left, [4, 3, 3])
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
