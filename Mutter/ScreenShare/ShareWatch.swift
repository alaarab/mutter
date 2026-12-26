import Foundation
import Observation
import WebRTC

@MainActor
@Observable
final class ShareWatch: NSObject {
    private(set) var share: ActiveShare
    private(set) var videoTrack: RTCVideoTrack?
    private(set) var stats = ShareStats()
    private(set) var connectionState = "Connecting…"
    private(set) var error: String?

    var id: String { share.id }
    var isLive: Bool { connectionState == "Live" }

    @ObservationIgnored private let sender: SignalSender
    @ObservationIgnored private let configuration: () -> RTCConfiguration
    @ObservationIgnored private(set) var deadline: Timer?
    @ObservationIgnored private var sentWatch = false
    @ObservationIgnored private var peerConnection: RTCPeerConnection?
    @ObservationIgnored private var statsTimer: Timer?
    @ObservationIgnored private var lastBytes: UInt64 = 0
    @ObservationIgnored private var lastStatsAt = Date()
    @ObservationIgnored private var pendingCandidates: [ICECandidateInit] = []
    @ObservationIgnored private var remoteDescriptionSet = false
    @ObservationIgnored private var localCandidates = ICECandidateBatcher()
    @ObservationIgnored private var isClosed = false
    @ObservationIgnored private let tag = Int64.random(in: 1...Int64(Int32.max))

    private static let gatheringDeadline: TimeInterval = 1.5
    private static let gatheringPollNanoseconds: UInt64 = 50_000_000
    private static let maximumQueuedCandidates = 256

    init(share: ActiveShare, sender: SignalSender, configuration: @escaping () -> RTCConfiguration) {
        self.share = share
        self.sender = sender
        self.configuration = configuration
        super.init()
    }

    func start(allow: @escaping (Date) -> Bool) {
        DiagnosticsLog.shared.add("share", "watching \(share.title)")
        deadline = Timer.scheduledTimer(withTimeInterval: 25, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.isClosed, !self.isLive else { return }
                self.error = "Timed out connecting to the sharer."
                self.connectionState = "Connection failed"
                self.close(sendLeave: true)
            }
        }
        sender.send(.watch(share.id, tag: tag), to: [share.sender], scope: localCandidates.scope) { [weak self] now in
            guard let self, !self.isClosed else { return false }
            if self.sentWatch { return true }
            self.sentWatch = allow(now)
            self.connectionState = self.sentWatch ? "Connecting…" : "Retrying shortly…"
            return self.sentWatch
        }
    }

    func refresh(_ updated: ActiveShare) {
        share = updated
    }

    func receiveOffer(_ message: SignalMessage) {
        guard !isClosed, sentWatch, let sdp = message.sdp else { return }
        guard !message.isForAnotherWatch(than: tag) else {
            DiagnosticsLog.shared.add("share", "ignored an offer for an earlier watch")
            return
        }
        Task { await accept(offer: sdp, tag: message.watchTag) }
    }

    func receiveCandidates(_ candidates: [ICECandidateInit]) {
        guard !isClosed, sentWatch else { return }
        let accepted = candidates.prefix(Self.maximumQueuedCandidates).filter { $0.candidate.utf8.count <= 4096 }
        if let peerConnection, remoteDescriptionSet {
            addCandidates(accepted, to: peerConnection)
        } else {
            let room = max(0, Self.maximumQueuedCandidates - pendingCandidates.count)
            pendingCandidates.append(contentsOf: accepted.prefix(room))
        }
    }

    func close(sendLeave: Bool) {
        guard !isClosed else { return }
        isClosed = true
        deadline?.invalidate()
        deadline = nil
        sender.cancel(scope: localCandidates.scope)
        localCandidates.cancel()
        pendingCandidates.removeAll()
        remoteDescriptionSet = false
        if sendLeave && sentWatch { sender.send(.leave(share.id), to: [share.sender]) }
        statsTimer?.invalidate()
        statsTimer = nil
        peerConnection?.close()
        peerConnection = nil
        videoTrack = nil
    }

    private func addCandidates(_ candidates: [ICECandidateInit], to connection: RTCPeerConnection) {
        for candidate in candidates {
            let iceCandidate = RTCIceCandidate(sdp: candidate.candidate, sdpMLineIndex: candidate.sdpMLineIndex ?? 0, sdpMid: candidate.sdpMid)
            connection.add(iceCandidate) { error in
                if let error { DiagnosticsLog.shared.add("share", "ice candidate rejected: \(error.localizedDescription)") }
            }
        }
    }

    private func accept(offer sdp: String, tag: Int64?) async {
        guard !isClosed else { return }
        let shareID = share.id
        let sharer = share.sender
        sender.cancel(scope: localCandidates.scope)
        localCandidates.cancel()
        localCandidates = ICECandidateBatcher()
        peerConnection?.close()
        remoteDescriptionSet = false
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let connection = ScreenShareModel.factory.peerConnection(with: configuration(), constraints: constraints, delegate: self) else {
            error = "Couldn't start the viewer."
            close(sendLeave: true)
            return
        }
        peerConnection = connection
        let receiveOnly = RTCRtpTransceiverInit()
        receiveOnly.direction = .recvOnly
        connection.addTransceiver(of: .video, init: receiveOnly)

        do {
            try await connection.setRemoteDescription(RTCSessionDescription(type: .offer, sdp: sdp))
            guard isCurrent(connection) else { return }
            remoteDescriptionSet = true
            if !pendingCandidates.isEmpty {
                addCandidates(pendingCandidates, to: connection)
                pendingCandidates.removeAll()
            }
            let answer = try await connection.answer(for: constraints)
            guard isCurrent(connection) else { return }
            try await connection.setLocalDescription(answer)
            guard isCurrent(connection) else { return }
            await waitForGathering(connection)
            guard isCurrent(connection), let local = connection.localDescription else { return }
            sender.send(.answer(shareID, sdp: local.sdp, tag: tag), to: [sharer], replacing: "answer:\(sharer):\(shareID)", scope: localCandidates.scope)
            localCandidates.activate(localSDP: local.sdp) { [weak self, weak connection] candidates in
                guard let self, let connection, self.isCurrent(connection) else { return }
                self.sender.send(SignalMessage(kind: .ice, id: shareID, candidates: candidates), to: [sharer], scope: self.localCandidates.scope)
            }
            startStats()
        } catch {
            guard isCurrent(connection) else { return }
            self.error = error.localizedDescription
            DiagnosticsLog.shared.add("share", "answer failed: \(error.localizedDescription)")
            close(sendLeave: true)
        }
    }

    private func isCurrent(_ connection: RTCPeerConnection) -> Bool {
        !isClosed && peerConnection === connection
    }

    private func waitForGathering(_ connection: RTCPeerConnection) async {
        let deadline = Date().addingTimeInterval(Self.gatheringDeadline)
        while connection.iceGatheringState != .complete, Date() < deadline {
            try? await Task.sleep(nanoseconds: Self.gatheringPollNanoseconds)
        }
    }

    private func startStats() {
        statsTimer?.invalidate()
        lastBytes = 0
        lastStatsAt = Date()
        statsTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.sampleStats() }
        }
    }

    private func sampleStats() {
        guard let peerConnection else { return }
        peerConnection.statistics { [weak self] report in
            Task { @MainActor in self?.apply(report) }
        }
    }

    private func apply(_ report: RTCStatisticsReport) {
        var updated = stats
        let allStatistics = report.statistics
        for (_, entry) in allStatistics where entry.type == "inbound-rtp" && (entry.values["kind"] as? String) == "video" {
            if let width = entry.values["frameWidth"] as? NSNumber { updated.width = width.intValue }
            if let height = entry.values["frameHeight"] as? NSNumber { updated.height = height.intValue }
            if let framesPerSecond = entry.values["framesPerSecond"] as? NSNumber { updated.fps = Int(framesPerSecond.doubleValue.rounded()) }
            if let received = entry.values["bytesReceived"] as? NSNumber {
                let bytes = received.uint64Value
                let elapsed = Date().timeIntervalSince(lastStatsAt)
                if lastBytes > 0, elapsed > 0, bytes >= lastBytes {
                    updated.kbps = Int(Double(bytes - lastBytes) * 8 / 1000 / elapsed)
                }
                lastBytes = bytes
                lastStatsAt = Date()
            }
            if let codecIdentifier = entry.values["codecId"] as? String,
               let codec = allStatistics[codecIdentifier],
               let mimeType = codec.values["mimeType"] as? String {
                updated.codec = mimeType.replacingOccurrences(of: "video/", with: "")
            }
        }
        stats = updated
    }

    private func adopt(_ track: RTCVideoTrack, from connection: RTCPeerConnection) {
        guard isCurrent(connection) else { return }
        videoTrack = track
    }

    private func updateConnectionState(_ newState: RTCIceConnectionState, from connection: RTCPeerConnection) {
        guard isCurrent(connection) else { return }
        let label: String
        switch newState {
        case .checking: label = "Connecting…"
        case .connected, .completed:
            deadline?.invalidate()
            deadline = nil
            label = "Live"
        case .disconnected: label = "Reconnecting…"
        case .failed: label = "Connection failed"
        case .closed: label = "Closed"
        default: label = "Connecting…"
        }
        connectionState = label
        DiagnosticsLog.shared.add("share", "\(share.title) ice → \(label)")
        if newState == .failed {
            error = "Couldn't connect to the sharer. A TURN server may be needed on this network."
        }
    }

    private func addLocalCandidate(_ candidate: ICECandidateInit, from connection: RTCPeerConnection) {
        guard isCurrent(connection) else { return }
        localCandidates.add(candidate)
    }
}

extension ShareWatch: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {
        guard let track = stream.videoTracks.first else { return }
        Task { @MainActor in self.adopt(track, from: peerConnection) }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}

    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor in self.updateConnectionState(newState, from: peerConnection) }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let value = ICECandidateInit(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex)
        Task { @MainActor in self.addLocalCandidate(value, from: peerConnection) }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams mediaStreams: [RTCMediaStream]) {
        guard let track = rtpReceiver.track as? RTCVideoTrack else { return }
        Task { @MainActor in self.adopt(track, from: peerConnection) }
    }
}
