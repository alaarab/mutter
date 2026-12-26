import MumbleProtocol
import XCTest
@testable import MumbleClient

private func isAudio(_ packet: Data) -> Bool {
    // Legacy clients omit the sender that the server supplies on the way back.
    guard !packet.isEmpty else { return false }
    var incoming = Data(packet)
    incoming.insert(1, at: 1)
    if case .audio? = VoiceCodec.decode(incoming, format: .legacy) { return true }
    return false
}

private final class TestVoice: VoiceTransport {
    var onReady: (() -> Void)?
    var onDatagram: ((Data) -> Void)?
    var onFailure: ((Error) -> Void)?
    let peer: CryptState
    var packets: [Data] = []
    var audio: [Data] { packets.filter(isAudio) }

    init(peer: CryptState) { self.peer = peer }
    var packetsSent: UInt32 { UInt32(packets.count) }
    var bytesIn: UInt64 = 0
    var bytesOut: UInt64 = 0
    var cancelled = false

    func start() { onReady?() }
    func send(_ data: Data) {
        guard let plain = peer.decrypt(data) else { return XCTFail("Unreadable UDP packet") }
        packets.append(plain)
    }
    func cancel() { cancelled = true }
}

private final class TestCall: ControlTransport {
    var onEvent: ((ControlConnection.Event) -> Void)?
    var bytesIn: UInt64 = 0
    var bytesOut: UInt64 = 0
    var cancelled = false
    var tunnels: [Data] = []
    var tunneledAudio: [Data] { tunnels.filter(isAudio) }
    var requests = 0
    var voices: [TestVoice] = []
    var time = Date()
    let peer = CryptState()
    let ping = VoiceCodec.encodePing(UDPPing(timestamp: 1), format: .legacy)

    func send(_ data: Data, written: (() -> Void)?) {
        var parser = ControlFrameParser()
        parser.append(data)
        guard let frame = try? parser.nextFrame() else { return XCTFail("Invalid control frame") }
        if frame.type == MessageType.cryptSetup.rawValue && frame.payload.isEmpty { requests += 1 }
        if frame.type == MessageType.udpTunnel.rawValue { tunnels.append(frame.payload) }
        written?()
    }

    func cancel() { cancelled = true }

    func setup(_ message: CryptSetupMessage) {
        onEvent?(.frame(ControlFrame(type: MessageType.cryptSetup.rawValue, payload: message.encodePayload())))
    }

    func start() {
        let key = Data(repeating: 1, count: 16)
        let tx = Data(repeating: 2, count: 16)
        let rx = Data(repeating: 3, count: 16)
        XCTAssertTrue(peer.setKey(key, clientNonce: rx, serverNonce: tx))
        setup(CryptSetupMessage(key: key, clientNonce: tx, serverNonce: rx))
        var sync = ProtobufWriter()
        sync.uint32(1, 1)
        onEvent?(.frame(ControlFrame(type: MessageType.serverSync.rawValue, payload: sync.data)))
        reply()
    }

    func reply(to probe: Data? = nil) {
        guard let voice = voices.last, let plain = probe ?? voice.packets.last(where: {
            if case .ping? = VoiceCodec.decode($0, format: .legacy) { return true }
            return false
        }), let reply = peer.encrypt(plain) else { return XCTFail("Missing UDP probe") }
        voice.onDatagram?(reply)
    }

    @MainActor
    func connect() -> MumbleClient {
        let client = MumbleClient(now: { self.time }, automaticEvents: false)
        client.makeControl = { _, _, _, _ in self }
        client.makeVoice = { _, _ in
            let voice = TestVoice(peer: self.peer)
            self.voices.append(voice)
            return voice
        }
        client.connect(to: ServerEndpoint(host: "test.invalid", port: 64738), options: ConnectionOptions(username: "Me"))
        return client
    }
}

@MainActor
final class UDPRecoveryTests: XCTestCase {
    private func step(_ client: MumbleClient, _ body: @escaping () -> Void) async {
        let done = expectation(description: "client queue")
        client.queue.async {
            body()
            done.fulfill()
        }
        await fulfillment(of: [done], timeout: 2)
    }

    func testFailedReceivesRequestResyncDuringTCPFallback() async {
        let call = TestCall()
        let client = call.connect()
        defer { client.disconnect() }
        await step(client) {
            guard let voice = call.voices.first else { return XCTFail("No UDP transport") }
            let nonce = Data(repeating: 4, count: 16)
            XCTAssertTrue(call.peer.setEncryptIV(Array(nonce)))
            func deliver() {
                if let packet = call.peer.encrypt(call.ping) { voice.onDatagram?(packet) }
            }
            deliver()
            XCTAssertEqual(call.requests, 0)
            call.time.addTimeInterval(11)
            client.tick()
            XCTAssertEqual(call.requests, 0)
            XCTAssertEqual(call.tunnels.count, 1)
            for _ in 0..<10 { deliver() }
            XCTAssertEqual(call.requests, 1)
            call.time.addTimeInterval(6)
            deliver()
            XCTAssertEqual(call.requests, 2)
            call.setup(CryptSetupMessage(serverNonce: Data(call.peer.encryptIV)))
            deliver()
            client.tick()
            call.reply()
        }
        client.sendAudio(opus: Data([7]), frameCount: 2, isTerminator: false)
        await step(client) {
            client.tick()
            var audio = AudioPacket()
            audio.opusData = Data([7])
            XCTAssertEqual(call.voices.first?.audio.last,
                           VoiceCodec.encodeAudio(audio, format: .legacy))
        }
    }

    func testSilentPathIsReplacedAndOldRepliesCannotRestoreUDP() async {
        let call = TestCall()
        let client = call.connect()
        defer { client.disconnect() }
        await step(client) {
            client.tick()
            guard let old = call.voices.first, let probe = old.packets.last else { return XCTFail("No probe") }
            call.time.addTimeInterval(6)
            client.tick()
            call.time.addTimeInterval(6)
            client.tick()
            call.reply(to: probe)
        }
        client.sendAudio(opus: Data([1]), frameCount: 2, isTerminator: false)
        await step(client) {
            XCTAssertEqual(call.tunneledAudio.count, 1)
            XCTAssertEqual(call.voices.first?.audio.count, 0)
            client.networkReturned()
            XCTAssertEqual(call.voices.first?.cancelled, true)
            XCTAssertEqual(call.voices.count, 2)
        }
        client.sendAudio(opus: Data([2]), frameCount: 2, isTerminator: false)
        await step(client) {
            XCTAssertEqual(call.tunneledAudio.count, 2)
            XCTAssertEqual(call.voices.last?.audio.count, 0)
            call.reply()
        }
        client.sendAudio(opus: Data([3]), frameCount: 2, isTerminator: false)
        await step(client) {
            client.tick()
            XCTAssertEqual(call.voices.last?.audio.count, 1)
            XCTAssertEqual(call.tunneledAudio.count, 2)
            XCTAssertFalse(call.cancelled)
        }
    }

    func testFailedUDPIsReplacedOnTheSameCallAndProbedBeforeVoice() async {
        let call = TestCall()
        let client = call.connect()
        await step(client) {
            let old = call.voices.first
            old?.onFailure?(ConnectionError.timeout)
            XCTAssertEqual(old?.cancelled, true)
            call.time.addTimeInterval(1)
            client.tick()
            XCTAssertEqual(call.voices.count, 1)
        }
        client.sendAudio(opus: Data([8]), frameCount: 2, isTerminator: false)
        await step(client) {
            client.tick()
            var audio = AudioPacket()
            audio.opusData = Data([8])
            XCTAssertEqual(call.tunneledAudio.last, VoiceCodec.encodeAudio(audio, format: .legacy))
            call.time.addTimeInterval(5)
            client.tick()
            XCTAssertEqual(call.voices.count, 2)
            call.voices.first?.onFailure?(ConnectionError.timeout)
            XCTAssertEqual(call.voices.last?.cancelled, false)
        }
        client.sendAudio(opus: Data([8]), frameCount: 2, isTerminator: false)
        await step(client) {
            client.tick()
            var audio = AudioPacket()
            audio.frameNumber = 2
            audio.opusData = Data([8])
            XCTAssertEqual(call.tunneledAudio.last, VoiceCodec.encodeAudio(audio, format: .legacy))
            call.reply()
        }
        client.sendAudio(opus: Data([9]), frameCount: 2, isTerminator: false)
        await step(client) {
            client.tick()
            var audio = AudioPacket()
            audio.frameNumber = 4
            audio.opusData = Data([9])
            XCTAssertEqual(call.voices.last?.audio.last,
                           VoiceCodec.encodeAudio(audio, format: .legacy))
            XCTAssertFalse(call.cancelled)
            XCTAssertEqual(client.connectionNumber, 1)
            call.voices.last?.onFailure?(ConnectionError.timeout)
        }
        client.disconnect()
        await step(client) {
            call.time.addTimeInterval(6)
            client.tick()
            XCTAssertEqual(call.voices.count, 2)
        }
    }
}
