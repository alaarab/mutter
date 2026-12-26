import Foundation
import Observation
import WebRTC
import MumbleClient

final class VP8OnlyEncoderFactory: NSObject, RTCVideoEncoderFactory {
    func createEncoder(_ info: RTCVideoCodecInfo) -> RTCVideoEncoder? {
        info.name == kRTCVideoCodecVp8Name ? RTCVideoEncoderVP8.vp8Encoder() : nil
    }

    func supportedCodecs() -> [RTCVideoCodecInfo] {
        [RTCVideoCodecInfo(name: kRTCVideoCodecVp8Name)]
    }
}

struct OwnScreenShare: Equatable {
    let id: String
    let width: Int
    let height: Int
    var viewers: Int
}

@MainActor
@Observable
final class ScreenSharer: NSObject {
    private(set) var sharing: OwnScreenShare?
    private(set) var problem: String?
    private(set) var isReady = false

    @ObservationIgnored private let client: MumbleClient
    @ObservationIgnored private let sender: SignalSender
    @ObservationIgnored private let configuration: () -> RTCConfiguration
    @ObservationIgnored private let receiver = BroadcastReceiver()
    @ObservationIgnored private var videoSource: RTCVideoSource?
    @ObservationIgnored private var videoCapturer: RTCVideoCapturer?
    @ObservationIgnored private var videoTrack: RTCVideoTrack?
    @ObservationIgnored private var audience: ShareAudience?
    @ObservationIgnored private var viewers: [UInt32: ViewerConnection] = [:]
    @ObservationIgnored private var membershipTimer: Timer?

    static let title = "iPhone screen"
    private static let shareIdLength = 8
    private static let gatheringDeadline: TimeInterval = 2.5
    private static let gatheringPollNanoseconds: UInt64 = 50_000_000
    private static let maximumBitrate: NSNumber = 2_500_000

    @ObservationIgnored private static let factory: RTCPeerConnectionFactory = {
        _ = ScreenShareModel.factory
        return RTCPeerConnectionFactory(encoderFactory: VP8OnlyEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
    }()

    @MainActor final class ViewerConnection {
        let connection: RTCPeerConnection
        let watchTag: Int64?
        var answered = false
        var connected = false
        var waitingCandidates: [ICECandidateInit] = []
        let localCandidates = ICECandidateBatcher()

        init(connection: RTCPeerConnection, watchTag: Int64?) {
            self.connection = connection
            self.watchTag = watchTag
        }
    }

    init(client: MumbleClient, sender: SignalSender, configuration: @escaping () -> RTCConfiguration) {
        self.client = client
        self.sender = sender
        self.configuration = configuration
        super.init()
        receiver.onConnect = { [weak self] in
            Task { @MainActor in self?.broadcastDidConnect() }
        }
        receiver.onDisconnect = { [weak self] in
            Task { @MainActor in self?.broadcastDidDisconnect() }
        }
        receiver.onFrame = { [weak self] frame in
            self?.capture(frame)
        }
    }

    nonisolated private func capture(_ frame: RTCVideoFrame) {
        Task { @MainActor in
            guard let source = self.videoSource, let capturer = self.videoCapturer else {
                let quarterTurn = frame.rotation == ._90 || frame.rotation == ._270
                let width = Int(quarterTurn ? frame.height : frame.width)
                let height = Int(quarterTurn ? frame.width : frame.height)
                self.beginSharing(width: width, height: height)
                return
            }
            source.capturer(capturer, didCapture: frame)
        }
    }

    func prepare() {
        problem = nil
        guard !isReady else { return }
        isReady = receiver.start()
        if !isReady { DiagnosticsLog.shared.add("share", "screen sharing unavailable: no app group container") }
    }

    func shutDown() {
        stop()
        receiver.stop()
        isReady = false
    }

    func stop() {
        endSharing()
        receiver.disconnectClient()
    }

    func handle(_ message: SignalMessage, from session: UInt32) {
        guard let current = sharing, message.id == current.id else { return }
        switch message.kind {
        case .watch:
            audience?.watch(session) { [weak self] in
                await self?.offer(to: session, shareId: current.id, tag: message.watchTag)
            }
        case .answer:
            guard let sdp = message.sdp, !message.isForAnotherWatch(than: viewers[session]?.watchTag) else { return }
            answer(from: session, sdp: sdp)
        case .leave:
            audience?.leave(session)
            publishViewerCount()
        case .ice:
            guard let viewer = viewers[session] else { return }
            let candidates = Array((message.candidates ?? []).prefix(256).filter { $0.candidate.utf8.count <= 4096 })
            if viewer.answered {
                add(candidates, to: viewer.connection)
            } else {
                viewer.waitingCandidates.append(contentsOf: candidates.prefix(256 - viewer.waitingCandidates.count))
            }
        case .announce, .stop, .offer:
            break
        }
    }

    private func broadcastDidConnect() {
        problem = nil
        audience = ShareAudience(session: client.session, sender: sender, onMove: { [weak self] in
            self?.stop()
            let notice = "You stopped sharing your screen because you changed channels."
            self?.problem = notice
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                if self?.problem == notice { self?.problem = nil }
            }
        }, closeViewer: { [weak self] in self?.closeViewer($0) })
        guard audience != nil else {
            problem = "Connect to a server before sharing your screen."
            receiver.disconnectClient()
            return
        }
        DiagnosticsLog.shared.add("share", "broadcast extension connected")
    }

    private func broadcastDidDisconnect() {
        DiagnosticsLog.shared.add("share", "broadcast extension disconnected")
        endSharing()
    }

    private func beginSharing(width: Int, height: Int) {
        guard let audience, sharing == nil, client.session.state == .connected else { return }
        let source = Self.factory.videoSource(forScreenCast: true)
        let capturer = RTCVideoCapturer(delegate: source)
        let id = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(Self.shareIdLength))
        let track = Self.factory.videoTrack(with: source, trackId: "screen-\(id)")
        videoSource = source
        videoCapturer = capturer
        videoTrack = track
        sharing = OwnScreenShare(id: id, width: width, height: height, viewers: 0)
        var message = SignalMessage(kind: .announce, id: id)
        message.shareKind = "screen"
        message.title = Self.title
        message.width = width
        message.height = height
        message.audio = false
        audience.start(message)
        guard sharing != nil else { return }
        membershipTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.followMembership() }
        }
        DiagnosticsLog.shared.add("share", "sharing the screen at \(width)×\(height)")
    }

    private func endSharing() {
        audience?.stop()
        audience = nil
        guard sharing != nil else { return }
        membershipTimer?.invalidate()
        membershipTimer = nil
        videoTrack = nil
        videoCapturer = nil
        videoSource = nil
        sharing = nil
        DiagnosticsLog.shared.add("share", "stopped sharing the screen")
    }

    func followMembership() {
        guard let audience else { return }
        guard client.session.isConnected, client.session.me != nil else {
            stop()
            return
        }
        audience.followMembership()
        publishViewerCount()
    }

    private func offer(to session: UInt32, shareId: String, tag: Int64?) async {
        guard sharing?.id == shareId, let track = videoTrack else { return }
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let connection = Self.factory.peerConnection(with: configuration(), constraints: constraints, delegate: self) else { return }
        let viewer = ViewerConnection(connection: connection, watchTag: tag)
        viewers[session] = viewer
        let sendOnly = RTCRtpTransceiverInit()
        sendOnly.direction = .sendOnly
        sendOnly.streamIds = ["mutter-\(shareId)"]
        if let transceiver = connection.addTransceiver(with: track, init: sendOnly) {
            limitEncoding(transceiver.sender)
        }
        func isCurrent() -> Bool { sharing?.id == shareId && viewers[session] === viewer }
        do {
            let offer = try await connection.offer(for: constraints)
            guard isCurrent() else { return }
            try await connection.setLocalDescription(offer)
            guard isCurrent() else { return }
            let deadline = Date().addingTimeInterval(Self.gatheringDeadline)
            while connection.iceGatheringState != .complete, Date() < deadline {
                try? await Task.sleep(nanoseconds: Self.gatheringPollNanoseconds)
            }
            guard isCurrent(), let local = connection.localDescription else { return }
            var message = SignalMessage(kind: .offer, id: shareId)
            message.sdp = local.sdp
            message.watchTag = tag
            sender.send(message, to: [session], replacing: "offer:\(session):\(shareId)", scope: viewer.localCandidates.scope)
            viewer.localCandidates.activate(localSDP: local.sdp) { [weak self, weak viewer] candidates in
                guard let self, let viewer, self.sharing?.id == shareId, self.viewers[session] === viewer else { return }
                self.sender.send(SignalMessage(kind: .ice, id: shareId, candidates: candidates),
                                 to: [session], scope: viewer.localCandidates.scope)
            }
        } catch {
            guard isCurrent() else { return }
            DiagnosticsLog.shared.add("share", "offer failed: \(error.localizedDescription)")
            closeViewer(session)
        }
    }

    private func answer(from session: UInt32, sdp: String) {
        guard let viewer = viewers[session], !viewer.answered else { return }
        let viewerIdentity = ObjectIdentifier(viewer)
        viewer.connection.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
            let failure = error?.localizedDescription
            Task { @MainActor in
                guard let self, let viewer = self.viewers[session], ObjectIdentifier(viewer) == viewerIdentity else { return }
                if let failure {
                    DiagnosticsLog.shared.add("share", "answer rejected: \(failure)")
                    return
                }
                viewer.answered = true
                self.add(viewer.waitingCandidates, to: viewer.connection)
                viewer.waitingCandidates.removeAll()
            }
        }
    }

    private func add(_ candidates: [ICECandidateInit], to connection: RTCPeerConnection) {
        for candidate in candidates {
            let ice = RTCIceCandidate(sdp: candidate.candidate, sdpMLineIndex: candidate.sdpMLineIndex ?? 0, sdpMid: candidate.sdpMid)
            connection.add(ice) { _ in }
        }
    }

    private func limitEncoding(_ rtpSender: RTCRtpSender) {
        let parameters = rtpSender.parameters
        for encoding in parameters.encodings {
            encoding.maxBitrateBps = Self.maximumBitrate
            encoding.maxFramerate = NSNumber(value: BroadcastChannel.framesPerSecond)
        }
        parameters.degradationPreference = NSNumber(value: RTCDegradationPreference.maintainResolution.rawValue)
        rtpSender.parameters = parameters
    }

    private func closeViewer(_ session: UInt32) {
        guard let viewer = viewers.removeValue(forKey: session) else { return }
        sender.cancel(scope: viewer.localCandidates.scope)
        viewer.localCandidates.cancel()
        viewer.connection.close()
    }

    private func publishViewerCount() {
        guard var current = sharing else { return }
        let count = viewers.values.filter(\.connected).count
        if current.viewers != count {
            current.viewers = count
            sharing = current
        }
    }

    private func viewerSession(for connection: RTCPeerConnection) -> UInt32? {
        viewers.first { $0.value.connection === connection }?.key
    }
}

extension ScreenSharer: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor in
            guard let session = self.viewerSession(for: peerConnection), let viewer = self.viewers[session] else { return }
            viewer.connected = newState == .connected || newState == .completed
            if newState == .failed || newState == .closed {
                self.closeViewer(session)
            }
            self.publishViewerCount()
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let value = ICECandidateInit(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex)
        Task { @MainActor in
            guard let session = self.viewerSession(for: peerConnection), let viewer = self.viewers[session] else { return }
            viewer.localCandidates.add(value)
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}
