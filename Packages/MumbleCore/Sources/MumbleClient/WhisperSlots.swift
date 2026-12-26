import MumbleProtocol

/// A cleared number is safe for new UDP only once the server has seen the
/// clear. It cannot be reassigned at all while old UDP can still arrive.
struct WhisperSlots {
    private var clearedAfter: [VoiceTargetID: UInt64] = [:]
    private var lastDatagram: [VoiceTargetID: UInt64] = [:]
    private var sent: UInt64 = 0
    private var ping: (stamp: UInt64, sent: UInt64)?

    mutating func retire(_ id: VoiceTargetID, after pingStamp: UInt64) {
        clearedAfter[id] = pingStamp
    }

    mutating func confirmControl(_ stamp: UInt64) {
        clearedAfter = clearedAfter.filter { $0.value >= stamp }
    }

    mutating func sentAudio(_ id: VoiceTargetID) {
        sent += 1
        if id != .normal && id != .serverLoopback { lastDatagram[id] = sent }
    }

    mutating func sentPing(_ stamp: UInt64) {
        sent += 1
        ping = (stamp, sent)
    }

    mutating func confirmUDP(_ stamp: UInt64) {
        guard let ping, ping.stamp == stamp else { return }
        // A reply proves the server advanced past Mumble's late packet window.
        lastDatagram = lastDatagram.filter { $0.value + UInt64(CryptState.reorderWindow) > ping.sent }
    }

    func available(startingAt first: VoiceTargetID) -> VoiceTargetID? {
        guard (1...30).contains(first.rawValue) else { return nil }
        var fallback: VoiceTargetID?
        var id = first
        for _ in 1...30 {
            if lastDatagram[id] == nil {
                if clearedAfter[id] == nil { return id }
                if fallback == nil { fallback = id }
            }
            id = id.nextWhisper
        }
        // Rapid changes can exhaust the pool before the next ping. Keep one
        // number available for ordered control traffic even then.
        return fallback
    }

    func allowsUDP(_ id: VoiceTargetID) -> Bool {
        id == .normal || id == .serverLoopback ||
            (clearedAfter[id] == nil && (lastDatagram[id] != nil || lastDatagram.count < 29))
    }
}
