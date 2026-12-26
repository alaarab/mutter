import MumbleProtocol
import XCTest
@testable import MumbleClient

private final class TestVoice: VoiceTransport {
    var onReady: (() -> Void)?
    var onDatagram: ((Data) -> Void)?
    var onFailure: ((Error) -> Void)?
    var packets: [Data] = []
    var packetsSent: UInt32 { UInt32(packets.count) }
    var bytesIn: UInt64 = 0
    var bytesOut: UInt64 = 0
    var cancelled = false

    func start() { onReady?() }
    func send(_ data: Data) { packets.append(data) }
    func cancel() { cancelled = true }
}

private final class TestCall: ControlTransport {
    var onEvent: ((ControlConnection.Event) -> Void)?
    var bytesIn: UInt64 = 0
    var bytesOut: UInt64 = 0
    var cancelled = false
    var tunnels: [Data] = []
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

    func reply() {
        guard let voice = voices.last, let probe = voice.packets.last,
              let plain = peer.decrypt(probe), case .ping? = VoiceCodec.decode(plain, format: .legacy),
              let reply = peer.encrypt(plain) else { return XCTFail("Missing UDP probe") }
        voice.onDatagram?(reply)
    }

    @MainActor
    func connect() -> MumbleClient {
        let client = MumbleClient(now: { self.time })
        client.makeControl = { _, _, _, _ in self }
        client.makeVoice = { _, _ in
            let voice = TestVoice()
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
        }
        client.sendAudio(opus: Data([7]), frameCount: 2, isTerminator: false)
        await step(client) {
            var audio = AudioPacket()
            audio.opusData = Data([7])
            XCTAssertEqual(call.voices.first?.packets.last.flatMap(call.peer.decrypt),
                           VoiceCodec.encodeAudio(audio, format: .legacy))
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
            var audio = AudioPacket()
            audio.opusData = Data([8])
            XCTAssertEqual(call.tunnels.last, VoiceCodec.encodeAudio(audio, format: .legacy))
            call.time.addTimeInterval(5)
            client.tick()
            XCTAssertEqual(call.voices.count, 2)
            call.voices.first?.onFailure?(ConnectionError.timeout)
            XCTAssertEqual(call.voices.last?.cancelled, false)
        }
        client.sendAudio(opus: Data([8]), frameCount: 2, isTerminator: false)
        await step(client) {
            var audio = AudioPacket()
            audio.frameNumber = 2
            audio.opusData = Data([8])
            XCTAssertEqual(call.tunnels.last, VoiceCodec.encodeAudio(audio, format: .legacy))
            call.reply()
        }
        client.sendAudio(opus: Data([9]), frameCount: 2, isTerminator: false)
        await step(client) {
            var audio = AudioPacket()
            audio.frameNumber = 4
            audio.opusData = Data([9])
            XCTAssertEqual(call.voices.last?.packets.last.flatMap(call.peer.decrypt),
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
