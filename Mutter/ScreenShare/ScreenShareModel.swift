import Foundation
import Observation
import WebRTC
import MumbleClient
import MumbleProtocol

struct ActiveShare: Identifiable, Equatable {
    let id: String
    let sender: UInt32
    let arrivalNumber: Int
    var title: String
    var isCamera: Bool
    var width: Int
    var height: Int
    var lastSeen: Date

    var noun: String { isCamera ? "camera" : "screen" }
    var symbol: String { isCamera ? "video.fill" : "rectangle.on.rectangle.fill" }
}

struct ShareStats: Equatable {
    var width = 0
    var height = 0
    var fps = 0
    var kbps = 0
    var codec = ""

    var summary: String {
        var parts: [String] = []
        if width > 0 { parts.append("\(width)×\(height)") }
        if fps > 0 { parts.append("\(fps) fps") }
        if kbps > 0 { parts.append(kbps >= 1000 ? String(format: "%.1f Mbps", Double(kbps) / 1000) : "\(kbps) kbps") }
        if !codec.isEmpty { parts.append(codec) }
        return parts.joined(separator: " · ")
    }
}

@MainActor
@Observable
final class ScreenShareModel: NSObject {
    private(set) var shares: [String: ActiveShare] = [:]
    private(set) var watches: [ShareWatch] = []
    private(set) var spotlightID: String?
    private(set) var notice: String?

    var turnServer: (url: String, username: String, password: String)?
    @ObservationIgnored var onSharerMessage: ((SignalMessage, UInt32) -> Void)?

    @ObservationIgnored private let client: MumbleClient
    @ObservationIgnored let sender: SignalSender
    @ObservationIgnored private let reassembler = SignalReassembler()
    @ObservationIgnored private var watchLimiter = ShareWatchLimiter()
    @ObservationIgnored private var pruneTimer: Timer?
    @ObservationIgnored private var noticeTask: Task<Void, Never>?

    private static let defaultStun = "stun:stun.l.google.com:19302"
    static let maximumWatches = 8
    private static let noticeDuration: UInt64 = 3_000_000_000

    @ObservationIgnored static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        RTCAudioSession.sharedInstance().useManualAudio = true
        RTCAudioSession.sharedInstance().isAudioEnabled = false
        return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
    }()

    init(client: MumbleClient, sender: SignalSender? = nil) {
        self.client = client
        self.sender = sender ?? SignalSender { client.sendPluginData(to: $0, dataId: RTCSignal.dataId, data: $1) }
        super.init()
        pruneTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.pruneDepartedSharers() }
        }
    }

    var availableShares: [ActiveShare] { shares.values.filter(canWatch).sorted { $0.lastSeen > $1.lastSeen } }
    var isWatching: Bool { !watches.isEmpty }
    var spotlight: ShareWatch? { watches.first { $0.id == spotlightID } ?? watches.first }
    var unwatchedShares: [ActiveShare] { availableShares.filter { share in !watches.contains { $0.id == share.id } } }

    func watch(for shareID: String) -> ShareWatch? {
        watches.first { $0.id == shareID }
    }

    func handle(_ plugin: PluginDataTransmissionMessage) {
        guard plugin.dataId == RTCSignal.dataId,
              let from = plugin.senderSession,
              client.session.users[from] != nil,
              let message = reassembler.receive(from: from, data: plugin.data),
              !message.id.isEmpty, message.id.utf8.count <= 256 else { return }
        switch message.kind {
        case .announce:
            handleAnnounce(message, from: from)
        case .stop:
            guard shares[message.id]?.sender == from else { return }
            let title = displayName(for: shares[message.id])
            shares[message.id] = nil
            if watch(for: message.id) != nil {
                endWatch(message.id, sendLeave: false)
                if isWatching { showNotice("\(title) stopped sharing") }
            }
        case .offer:
            guard let watch = watch(for: message.id), watch.share.sender == from else { return }
            watch.receiveOffer(message)
        case .ice:
            guard let watch = watch(for: message.id), watch.share.sender == from else {
                onSharerMessage?(message, from)
                return
            }
            watch.receiveCandidates(message.candidates ?? [])
        case .watch, .answer, .leave:
            onSharerMessage?(message, from)
        }
    }

    private func handleAnnounce(_ message: SignalMessage, from sender: UInt32) {
        guard let user = client.session.users[sender], user.channelID == client.session.me?.channelID else { return }
        if let known = shares[message.id], !isPresent(known) {
            shares[message.id] = nil
            endWatch(message.id, sendLeave: false)
        }
        guard shares[message.id] == nil || shares[message.id]?.sender == sender else { return }
        guard shares.count < 256 || shares[message.id] != nil else { return }
        let share = ActiveShare(
            id: message.id,
            sender: sender,
            arrivalNumber: user.arrivalNumber,
            title: String((message.title ?? user.name).prefix(512)),
            isCamera: message.shareKind == "camera",
            width: message.width ?? 0,
            height: message.height ?? 0,
            lastSeen: Date()
        )
        let isNew = shares[message.id] == nil
        shares[message.id] = share
        watch(for: message.id)?.refresh(share)
        if isNew { DiagnosticsLog.shared.add("share", "\(share.title) announced by session \(sender)") }
    }

    /// A screen wins over a camera when someone shares both.
    func badgeSymbol(for session: UInt32) -> String? {
        let shared = shares.values.filter { $0.sender == session && isPresent($0) }
        return (shared.first { !$0.isCamera } ?? shared.first)?.symbol
    }

    func displayName(for share: ActiveShare?) -> String {
        guard let share, isPresent(share) else { return "Someone" }
        return client.session.users[share.sender]?.name ?? share.title
    }

    private func isPresent(_ share: ActiveShare) -> Bool {
        let session = client.session
        guard let user = session.users[share.sender] else { return false }
        return user.arrivalNumber == share.arrivalNumber && user.channelID == session.me?.channelID
    }

    func canWatch(_ share: ActiveShare) -> Bool {
        client.session.mediaConnection != nil && shares[share.id]?.sender == share.sender && isPresent(share)
    }

    func watch(_ share: ActiveShare) {
        guard canWatch(share) else { return }
        if watch(for: share.id)?.error != nil { endWatch(share.id, sendLeave: true) }
        if watch(for: share.id) == nil {
            guard watches.count < Self.maximumWatches else {
                showNotice("You can watch up to \(Self.maximumWatches) screens at once")
                return
            }
            let newWatch = ShareWatch(share: share, sender: sender, configuration: { [weak self] in
                self?.makeConfiguration() ?? RTCConfiguration()
            })
            watches.append(newWatch)
            newWatch.start { [weak self] now in
                guard let self, self.canWatch(share) else { return false }
                return self.watchLimiter.allow(share.sender, at: now)
            }
        }
        spotlightID = share.id
    }

    func watchAll() {
        let newestFirst = availableShares
        for share in newestFirst.reversed() where watch(for: share.id) == nil && watches.count < Self.maximumWatches {
            watch(share)
        }
        if let newest = newestFirst.first { spotlightID = newest.id }
    }

    func focus(_ shareID: String) {
        guard watch(for: shareID) != nil else { return }
        spotlightID = shareID
    }

    func stopWatching(_ shareID: String) {
        endWatch(shareID, sendLeave: true)
    }

    func stopWatching(sendLeave: Bool = true) {
        for watch in watches { watch.close(sendLeave: sendLeave) }
        watches.removeAll()
        spotlightID = nil
        clearNotice()
    }

    private func endWatch(_ shareID: String, sendLeave: Bool) {
        guard let index = watches.firstIndex(where: { $0.id == shareID }) else { return }
        watches[index].close(sendLeave: sendLeave)
        watches.remove(at: index)
        if spotlightID == shareID { spotlightID = watches.first?.id }
        if watches.isEmpty { clearNotice() }
    }

    private func showNotice(_ text: String) {
        noticeTask?.cancel()
        notice = text
        noticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.noticeDuration)
            guard !Task.isCancelled else { return }
            self?.notice = nil
        }
    }

    private func clearNotice() {
        noticeTask?.cancel()
        noticeTask = nil
        notice = nil
    }

    func reset() {
        stopWatching(sendLeave: false)
        shares.removeAll()
        watchLimiter.reset()
        sender.reset()
    }

    func pruneDepartedSharers() {
        let roster = client.session.users
        watchLimiter.forgetAll(except: Set(roster.keys))
        for share in shares.values where !isPresent(share) {
            shares[share.id] = nil
            if watch(for: share.id) != nil {
                endWatch(share.id, sendLeave: false)
                if isWatching { showNotice("\(share.title) left") }
            }
        }
    }

    func makeConfiguration() -> RTCConfiguration {
        let configuration = RTCConfiguration()
        var iceServers = [RTCIceServer(urlStrings: [Self.defaultStun])]
        if let turn = turnServer, !turn.url.isEmpty {
            iceServers.append(RTCIceServer(urlStrings: [turn.url], username: turn.username, credential: turn.password))
        }
        configuration.iceServers = iceServers
        configuration.sdpSemantics = .unifiedPlan
        configuration.bundlePolicy = .maxBundle
        configuration.rtcpMuxPolicy = .require
        configuration.continualGatheringPolicy = .gatherOnce
        return configuration
    }
}

@MainActor
final class ShareAudience {
    private let session: ServerSession
    private let channelID: UInt32
    private let sender: SignalSender
    private let onMove: () -> Void
    private let closeViewer: (UInt32) -> Void
    private var announcement: SignalMessage?
    private var announced: Set<UInt32> = []
    private var pending: [UInt32: Task<Void, Never>] = [:]
    private var watchLimiter = ShareWatchLimiter()

    init?(session: ServerSession, sender: SignalSender, onMove: @escaping () -> Void, closeViewer: @escaping (UInt32) -> Void) {
        guard session.isConnected, let me = session.me else { return nil }
        self.session = session
        channelID = me.channelID
        self.sender = sender
        self.onMove = onMove
        self.closeViewer = closeViewer
    }

    func start(_ message: SignalMessage) {
        announcement = message
        followMembership()
    }

    func followMembership() {
        guard let me = session.me, me.channelID == channelID else {
            onMove()
            return
        }
        guard let announcement else { return }
        let members: Set<UInt32> = session.mediaConnection == nil ? [] : Set(session.users.values
            .filter { $0.session != me.session && $0.channelID == channelID }.map(\.session))
        watchLimiter.forgetAll(except: Set(session.users.keys))
        let departed = announced.subtracting(members)
        if !departed.isEmpty {
            sender.cancel(scope: announcement.id, to: departed)
            for viewer in departed { leave(viewer) }
            sender.send(SignalMessage(kind: .stop, id: announcement.id), to: Array(departed))
        }
        sender.send(announcement, to: Array(members.subtracting(announced)), scope: announcement.id)
        announced = members
    }

    func stop() {
        guard let announcement else { return }
        sender.cancel(scope: announcement.id)
        for viewer in announced { leave(viewer) }
        sender.send(SignalMessage(kind: .stop, id: announcement.id), to: Array(announced))
        announced.removeAll()
        self.announcement = nil
    }

    func watch(_ viewer: UInt32, offer: @escaping @MainActor () async -> Void) {
        guard announced.contains(viewer), watchLimiter.allow(viewer) else { return }
        leave(viewer)
        pending[viewer] = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            self.pending[viewer] = nil
            guard self.session.mediaConnection != nil, self.session.me?.channelID == self.channelID,
                  self.session.users[viewer]?.channelID == self.channelID else { return }
            await offer()
        }
    }

    func leave(_ viewer: UInt32) {
        pending.removeValue(forKey: viewer)?.cancel()
        closeViewer(viewer)
    }
}
