import Foundation
import os
import MumbleProtocol

final class VoicePlayout {
    private static let maximumStreamCount = 64
    private static let pruneInterval: TimeInterval = 2
    private static let retiredStreamGracePeriod: TimeInterval = 1

    private var streams: [UInt32: UserStream] = [:]
    private var renderedStreams: [UserStream] = []
    private let streamsLock = OSAllocatedUnfairLock()
    private var lastPruneAt = Date()
    private var localVolumes: [UInt32: Float] = [:]
    // A decoder created off the lock must still belong to this run when published.
    private var generation: UUID?

    var activeStreams: [UserStream] { withStreams { renderedStreams } }

    private func withStreams<Result>(_ body: () -> Result) -> Result {
        streamsLock.lock()
        defer { streamsLock.unlock() }
        return body()
    }

    func receiveAudio(_ packet: AudioPacket) {
        guard let sender = packet.senderSession else { return }
        let (current, existing) = withStreams { (generation, streams[sender]) }
        guard let current else { return }
        guard let stream = existing ?? addStream(for: sender, generation: current) else { return }
        stream.push(packet)
        pruneIdleStreamsIfDue()
    }

    private func addStream(for sender: UInt32, generation current: UUID) -> UserStream? {
        if withStreams({ streams.count }) >= Self.maximumStreamCount {
            pruneIdleStreams()
            guard withStreams({ streams.count }) < Self.maximumStreamCount else { return nil }
        }
        guard let created = try? UserStream(session: sender) else { return nil }
        let previousSnapshot = withStreams { () -> [UserStream]? in
            guard generation == current else { return nil }
            created.volume = localVolumes[sender] ?? 1.0
            streams[sender] = created
            return publishRenderedStreams()
        }
        guard let previousSnapshot else { return nil }
        releaseAwayFromRenderThread([previousSnapshot])
        return created
    }

    func setDeafened(_ deafened: Bool, running: Bool) {
        if deafened || !running { suspend() }
        else { resume() }
    }

    func resume() {
        let next = UUID()
        withStreams { generation = next }
    }

    func suspend() {
        discardStreams(suspending: true)
    }

    func reset() {
        discardStreams(suspending: false)
    }

    private func discardStreams(suspending: Bool) {
        let retired = withStreams { () -> [UserStream] in
            if suspending {
                generation = nil
            } else {
                localVolumes = [:]
            }
            streams = [:]
            return publishRenderedStreams()
        }
        if !retired.isEmpty { releaseAwayFromRenderThread([retired]) }
    }

    func setVolume(_ volume: Float, for session: UInt32) {
        withStreams {
            localVolumes[session] = volume
            streams[session]?.volume = volume
        }
    }

    private func pruneIdleStreamsIfDue() {
        guard Date().timeIntervalSince(lastPruneAt) >= Self.pruneInterval else { return }
        pruneIdleStreams()
    }

    private func pruneIdleStreams() {
        lastPruneAt = Date()
        let candidates = withStreams { streams }
        let idleSessions = candidates.filter { $0.value.isIdle }.map(\.key)
        guard !idleSessions.isEmpty else { return }
        let retired = withStreams { () -> [[UserStream]] in
            var removed: [UserStream] = []
            for session in idleSessions {
                if let stream = streams.removeValue(forKey: session) { removed.append(stream) }
            }
            return [removed, publishRenderedStreams()]
        }
        releaseAwayFromRenderThread(retired)
    }

    private func publishRenderedStreams() -> [UserStream] {
        let previous = renderedStreams
        renderedStreams = Array(streams.values)
        return previous
    }

    private func releaseAwayFromRenderThread(_ retired: [[UserStream]]) {
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + Self.retiredStreamGracePeriod) {
            withExtendedLifetime(retired) {}
        }
    }
}
