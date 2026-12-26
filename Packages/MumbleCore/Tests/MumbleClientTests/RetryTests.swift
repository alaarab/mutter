import MumbleProtocol
import XCTest
@testable import MumbleClient

@MainActor
final class RetryTests: XCTestCase {
    private func ownMessage(_ delivery: MessageDelivery) -> ChatMessage {
        var message = ChatMessage(senderSession: 1, senderName: "Me", html: "hello", scope: .channel(0), isOwn: true)
        message.delivery = delivery
        message.serverNumber = 0
        return message
    }

    func testARejectedDraftIsNotAcknowledgedAsQueued() async {
        let client = MumbleClient()
        client.session.state = .connected  // The UI has not heard about the dropout yet.
        let answered = expectation(description: "send decision")
        client.sendText(html: "keep this", to: .user(2), recipientArrivalNumber: 3) { accepted in
            XCTAssertFalse(accepted)
            XCTAssertTrue(client.session.messages.isEmpty)
            answered.fulfill()
        }
        await fulfillment(of: [answered], timeout: 2)
    }

    func testHistoryUsesUTF8BytesAndAccountsForRemovingAndRestoringARetry() {
        let session = ServerSession()
        var message = ownMessage(.delivered)
        message.html = String(repeating: "é", count: 50_000)
        session.appendMessage(message)
        for _ in 0..<79 { session.appendMessage(message) }
        XCTAssertEqual(session.messages.count, 80)
        XCTAssertEqual(session.removeMessage(id: message.id), 0)
        session.insertMessage(message, at: 0)
        session.appendMessage(ownMessage(.sent))
        XCTAssertEqual(session.messages.count, 80)
        XCTAssertEqual(session.messages.last?.html, "hello")
    }

    func testIncomingImageNoticesDoNotKeepEvictedBodies() async {
        let client = MumbleClient()
        let published = expectation(description: "incoming images published")
        let publish = DispatchWorkItem {
            let image = String(repeating: "A", count: 120_000)
            for index in 0..<200 {
                let html = "\(index)<img src=\"data:image/png;base64,\(image)\">"
                let text = TextMessageMessage(message: html, channelIds: [0])
                let frame = ControlFrame(type: MessageType.textMessage.rawValue, payload: text.encodePayload())
                client.handleControl(.frame(frame))
            }
        }
        publish.notify(queue: .main) { published.fulfill() }
        client.queue.async(execute: publish)
        await fulfillment(of: [published], timeout: 10)
        let messages = client.session.messages
        let ids = client.session.notices.compactMap { notice -> UUID? in
            if case .textMessage(let id) = notice { return id }
            return nil
        }
        XCTAssertEqual(Set(ids).count, 200)
        XCTAssertEqual(messages.count, 66)
        XCTAssertEqual(Array(ids.suffix(messages.count)), messages.map(\.id))
        XCTAssertLessThanOrEqual(messages.reduce(0) { $0 + $1.html.utf8.count }, 8_000_000)
    }

    func testOnlyALostMessageCanBeRetried() {
        XCTAssertTrue(MessageDelivery.failed(reason: "connection lost", canRetry: true).canRetry)
        XCTAssertFalse(MessageDelivery.failed(reason: "Message too long", canRetry: false).canRetry)
        XCTAssertFalse(MessageDelivery.delivered.canRetry)
        XCTAssertFalse(MessageDelivery.sending.canRetry)
    }

    func testRetryRequiresConfirmationOfTheCurrentArrivalNotTheReusedNumber() {
        let client = MumbleClient()
        var lost = ownMessage(.failed(reason: "connection lost", canRetry: true))
        lost.scope = .user(2)
        lost.recipientName = "Sam"
        lost.recipientArrivalNumber = 1
        client.session.state = .connected
        client.session.messages = [lost]
        client.session.users = [2: User(session: 2, name: "Someone else")]
        XCTAssertNil(client.retryRecipient(for: lost))
        var back = User(session: 8, name: "Sam")
        back.arrivalNumber = 4
        client.session.users[8] = back
        XCTAssertEqual(client.retryRecipient(for: lost), back)
        client.session.users[8]?.arrivalNumber = 5
        client.retry(lost, confirming: back)
        XCTAssertEqual(client.session.messages, [lost], "confirmation expired before the tap")
        client.retry(lost, confirming: client.retryRecipient(for: lost))
        XCTAssertTrue(client.session.messages.isEmpty)
    }

    func testARefusedMessageStaysWhereItIs() {
        let client = MumbleClient()
        let refused = ownMessage(.failed(reason: "Message too long", canRetry: false))
        client.session.state = .connected
        client.session.messages = [refused]
        client.retry(refused)
        XCTAssertEqual(client.session.messages.map(\.id), [refused.id])
    }

    func testRetryWaitsForAConnection() {
        let client = MumbleClient()
        let lost = ownMessage(.failed(reason: "connection lost", canRetry: true))
        client.session.messages = [lost]
        client.retry(lost)
        XCTAssertEqual(client.session.messages.map(\.id), [lost.id])
    }

    func testRetryTakesTheMessageOutOnceAndPutsItBackIfItCannotBeSent() async throws {
        let client = MumbleClient()
        let before = ownMessage(.delivered)
        let lost = ownMessage(.failed(reason: "connection lost", canRetry: true))
        let after = ChatMessage(senderSession: 2, senderName: "Them", html: "hi", scope: .channel(0))
        client.session.state = .connected
        client.session.messages = [before, lost, after]

        client.retry(lost)
        client.retry(lost)
        XCTAssertEqual(client.session.messages.map(\.id), [before.id, after.id], "a second tap finds nothing to send")

        // The session says connected but the client never synced, so the send
        // cannot happen and the failed message returns to its place.
        for _ in 0..<100 where client.session.messages.count < 3 {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(client.session.messages.map(\.id), [before.id, lost.id, after.id])
        XCTAssertEqual(client.session.totalMessagesPosted, 0, "nothing new was posted")
    }

    func testRetryFromAnotherServerIsDropped() async throws {
        let client = MumbleClient()
        var fromAnotherServer = ownMessage(.failed(reason: "connection lost", canRetry: true))
        fromAnotherServer.serverNumber = 1
        client.session.state = .connected
        client.session.messages = [fromAnotherServer]

        client.retry(fromAnotherServer)
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertTrue(client.session.messages.isEmpty)
        XCTAssertEqual(client.session.totalMessagesPosted, 0)
    }
}
