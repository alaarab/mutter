import MumbleProtocol

/// Only samples for one audience and one opening of the microphone may contribute to a packet.
struct CaptureFrame {
    enum Mode { case closed, open, voiceActivity }

    struct Packet {
        let samples: [Float]
        let target: VoiceTargetID
        let terminator: Bool
    }

    private(set) var target: VoiceTargetID = .normal
    private(set) var generation: UInt64 = 0
    private(set) var mode: Mode = .closed
    private(set) var gateOpen = false
    var samples: [Float] = []

    mutating func select(_ next: VoiceTargetID, generation: UInt64 = 0, mode: Mode = .closed,
                         endTalk: (Packet) -> Void = { _ in }) -> Bool {
        guard target != next || self.generation != generation || self.mode != mode else { return false }
        if gateOpen {
            // Flush Opus lookahead with 10 ms of silence, before resetting the old encoder.
            endTalk(Packet(samples: [Float](repeating: 0, count: 480), target: target, terminator: true))
        }
        samples.removeAll(keepingCapacity: true)
        gateOpen = false
        target = next
        self.generation = generation
        self.mode = mode
        return true
    }

    mutating func append(_ input: [Float], generation: UInt64, clean: ([Float]) -> [Float]) {
        guard generation == self.generation else { return }
        samples.append(contentsOf: clean(input))
    }

    mutating func packet(_ frame: [Float], voiceActive: Bool) -> Packet? {
        let send = mode == .open || (mode == .voiceActivity && voiceActive)
        guard send || gateOpen else { return nil }
        // Only voice activation ends on a real frame, after its hangover.
        gateOpen = send
        return Packet(samples: frame, target: target, terminator: !send)
    }
}
