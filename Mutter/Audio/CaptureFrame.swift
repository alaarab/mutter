import MumbleProtocol

/// Only samples for one audience and one opening of the microphone may contribute to a packet.
struct CaptureFrame {
    enum Mode { case closed, open, voiceActivity }

    /// Round into the allowed interval. A delayed tap can end before a pending release.
    static func sampleRange(count: Int, rate: Double, hostTime: UInt64?, arrival: UInt64,
                            opened: UInt64, closed: UInt64?, seconds: (UInt64) -> Double) -> (range: Range<Int>, reachedClose: Bool) {
        let duration = Double(count) / rate
        guard let hostTime, hostTime <= arrival, seconds(arrival - hostTime) <= 1 else {
            // Without a start time the whole buffer must fit, even with 300 ms of delivery delay.
            guard arrival >= opened, seconds(arrival - opened) >= duration + 0.3,
                  arrival <= (closed ?? .max) else { return (0..<0, false) }
            return (0..<count, false)
        }
        func offset(_ time: UInt64) -> Double {
            time > hostTime ? seconds(time - hostTime) : 0
        }
        let first = Int(min(Double(count), offset(opened) * rate).rounded(.up))
        guard let closed else { return (first..<count, false) }
        let release = offset(closed)
        let end = Int(min(Double(count), release * rate).rounded(.down))
        return (first..<max(first, end), release <= duration)
    }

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
