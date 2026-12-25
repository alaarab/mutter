import MumbleProtocol

/// Only samples for one audience may contribute to a packet.
struct CaptureFrame {
    private(set) var target: VoiceTargetID = .normal
    var samples: [Float] = []

    mutating func select(_ next: VoiceTargetID) -> Bool {
        guard target != next else { return false }
        samples.removeAll(keepingCapacity: true)
        target = next
        return true
    }
}
