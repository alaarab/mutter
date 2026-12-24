import Foundation

@main
struct SignalProbe {
    @MainActor
    static func main() async throws {
        var encoder = SignalFragmenter()
        let message = SignalMessage(kind: .offer, id: "demo", sdp: (0..<300).map { _ in UUID().uuidString }.joined())
        let parts = try encoder.fragments(for: message)
        precondition(parts.count > 1)
        let decoder = SignalReassembler()
        var result: SignalMessage?
        for part in parts.reversed() { result = decoder.receive(from: 1, data: part) ?? result }
        precondition(result?.sdp == message.sdp)

        var announce = SignalMessage(kind: .announce, id: "phone")
        announce.shareKind = "screen"
        announce.title = "iPhone screen"
        announce.width = 590
        announce.height = 1280
        announce.audio = false
        let announceJSON = String(decoding: try JSONEncoder().encode(announce), as: UTF8.self)
        precondition(announceJSON.contains("\"kind\":\"screen\"") && announceJSON.contains("\"t\":\"announce\""))
        precondition(announceJSON.contains("\"w\":590") && announceJSON.contains("\"h\":1280"))
        let webAnnounce = Data(#"{"t":"announce","id":"web","kind":"camera","title":"Screen","w":640,"h":360,"audio":true}"#.utf8)
        let decodedAnnounce = try JSONDecoder().decode(SignalMessage.self, from: webAnnounce)
        precondition(decodedAnnounce.shareKind == "camera" && decodedAnnounce.width == 640)

        let webOffer = Data(#"{"t":"offer","id":"web","sdp":"v=0","n":2147483646}"#.utf8)
        let decodedOffer = try JSONDecoder().decode(SignalMessage.self, from: webOffer)
        precondition(decodedOffer.isForAnotherWatch(than: 7) && !decodedOffer.isForAnotherWatch(than: 2_147_483_646))
        precondition(!decodedOffer.isForAnotherWatch(than: nil) && !message.isForAnotherWatch(than: 7), "older apps send no tag")
        let watchJSON = String(decoding: try JSONEncoder().encode(SignalMessage.watch("web", tag: 7)), as: UTF8.self)
        precondition(watchJSON.contains("\"n\":7") && !announceJSON.contains("\"n\""))
        try await aCrowdedQueueKeepsTheStop()

        let bad = SignalReassembler()
        precondition(bad.receive(from: 1, data: Data([1, 1, 0, 1, 0]) + Data(repeating: 0, count: 1000)) == nil)
        precondition(bad.receive(from: 1, data: Data([1, 1, 0, 1, 2, 123, 125])) == nil)
        precondition(bad.receive(from: 1, data: Data([1, 1, 0, 1, 1, 255])) == nil)
        precondition(bad.receive(from: 1, data: Data([1, 1, 0, 2, 0, 123])) == nil)
        precondition(bad.receive(from: 1, data: Data([1, 1, 1, 2, 1, 125])) == nil)

        let flooded = SignalReassembler()
        for sender in 0..<1000 {
            precondition(flooded.receive(from: UInt32(sender), data: Data([1, 1, 0, 2, 0, 123])) == nil)
        }
        let watch = try encoder.fragments(for: .watch("valid", tag: 1))[0]
        precondition(flooded.receive(from: 1001, data: watch) == nil)
        _ = flooded.receive(from: 0, data: Data([1, 1, 1, 2, 0, 125]))
        precondition(flooded.receive(from: 1001, data: watch)?.id == "valid")

        let large = SignalMessage(kind: .offer, id: "large", sdp: String(repeating: "a", count: RTCSignal.maxPayload))
        do {
            _ = try encoder.fragments(for: large)
            preconditionFailure("Oversized outgoing message was accepted")
        } catch SignalError.tooLarge {}
        let payload = Deflate.compress(try JSONEncoder().encode(large))!
        precondition(Deflate.decompress(payload) == nil)
        print("PASS: native signal round-trip, malformed packets, memory budget, and decompression limits")
    }

    /// The first messages use up what the server allows at once, so the rest has to wait its turn.
    @MainActor
    static func aCrowdedQueueKeepsTheStop() async throws {
        var sent: [String] = []
        let decoder = SignalReassembler()
        let sender = SignalSender { _, data in
            if let message = decoder.receive(from: 1, data: data) { sent.append(message.kind.rawValue) }
        }
        for _ in 0..<12 { sender.send(.watch("share", tag: 1), to: [1]) }
        sender.send(SignalMessage(kind: .stop, id: "share"), to: [1])
        for _ in 0..<100 { sender.send(.leave("other"), to: [1]) }
        for _ in 0..<50 where sent.count < 13 { try await Task.sleep(nanoseconds: 100_000_000) }
        precondition(sent.prefix(12).allSatisfy { $0 == "watch" } && sent.dropFirst(12).first == "stop", "sent \(sent)")
        sender.reset()
    }
}
