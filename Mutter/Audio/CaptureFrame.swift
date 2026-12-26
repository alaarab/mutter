import MumbleProtocol

/// Only samples for one audience and one opening of the microphone may contribute to a packet.
struct CaptureFrame {
    enum Mode { case closed, open, voiceActivity }

    /// Round into the allowed interval. A delayed tap can end before a pending release.
    static func sampleRange(count: Int, rate: Double, hostTime: UInt64?, arrival: UInt64,
                            opened: UInt64, closed: UInt64?, seconds: (UInt64) -> Double) -> (range: Range<Int>, reachedClose: Bool) {
        let duration = Double(count) / rate
        guard let hostTime, hostTime <= arrival else {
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
    private var candidate: [Float]?
    private var lastVoiceAt = -Double.infinity
    var samples: [Float] = []

    mutating func select(_ next: VoiceTargetID, generation: UInt64 = 0, mode: Mode = .closed,
                         endTalk: (Packet) -> Void = { _ in }) -> Bool {
        guard target != next || self.generation != generation || self.mode != mode else { return false }
        if gateOpen {
            // Flush Opus lookahead with 10 ms of silence, before resetting the old encoder.
            endTalk(Packet(samples: [Float](repeating: 0, count: 480), target: target, terminator: true))
        }
        candidate = nil
        lastVoiceAt = -Double.infinity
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

    mutating func nextFrame(size: Int, padLast: Bool) -> [Float]? {
        guard !samples.isEmpty, padLast || samples.count >= size else { return nil }
        let count = min(samples.count, size)
        var frame = Array(samples.prefix(count))
        samples.removeFirst(count)
        if count < size { frame += [Float](repeating: 0, count: size - count) }
        return frame
    }

    mutating func encode(_ frame: [Float], aboveThreshold: Bool, now: Double, emit: (Packet) -> Void) {
        if mode == .voiceActivity {
            if aboveThreshold {
                if !gateOpen, candidate == nil {
                    candidate = frame
                    return
                }
                if let candidate { emit(Packet(samples: candidate, target: target, terminator: false)) }
                lastVoiceAt = now
            }
            candidate = nil
        }
        if let packet = packet(frame, voiceActive: now - lastVoiceAt < 0.35) { emit(packet) }
    }

    mutating func packet(_ frame: [Float], voiceActive: Bool) -> Packet? {
        let send = mode == .open || (mode == .voiceActivity && voiceActive)
        guard send || gateOpen else { return nil }
        // Only voice activation ends on a real frame, after its hangover.
        gateOpen = send
        return Packet(samples: frame, target: target, terminator: !send)
    }
}

/// A release may still be waiting for its tap when the next press arrives.
struct CaptureReleases {
    typealias Opening = (time: UInt64, mode: CaptureFrame.Mode)
    private var releases: [(time: UInt64, next: Opening?)] = []
    var closingAt: UInt64? { releases.first?.time }

    mutating func deferChange(to mode: CaptureFrame.Mode, at time: UInt64, current: CaptureFrame) -> Bool {
        if mode == .closed {
            guard !releases.isEmpty || current.mode == .open || current.gateOpen else { return false }
            if releases.isEmpty || releases.last?.next != nil { releases.append((time, nil)) }
        } else {
            guard !releases.isEmpty else { return false }
            releases[releases.count - 1].next = (time, mode)
        }
        return true
    }

    mutating func advance() -> Opening {
        let release = releases.removeFirst()
        return release.next ?? (release.time, .closed)
    }

    func split(count: Int, rate: Double, hostTime: UInt64?, arrival: UInt64, opened: UInt64,
               seconds: (UInt64) -> Double, consume: (Range<Int>) -> Void, finish: () -> Void) {
        var start = opened
        for index in 0...releases.count {
            let release = index < releases.count ? releases[index] : nil
            let (range, reachedClose) = CaptureFrame.sampleRange(count: count, rate: rate, hostTime: hostTime,
                arrival: arrival, opened: start, closed: release?.time, seconds: seconds)
            if !range.isEmpty { consume(range) }
            guard reachedClose else { return }
            finish()
            guard let next = release?.next else { return }
            start = next.time
        }
    }
}
