#if canImport(Network)
import Foundation
import Network
import Security
import MumbleProtocol

public enum CertificateTrustQuestion: Sendable {
    case firstContact(ServerCertificateInfo)
    case changed(expected: Data, actual: ServerCertificateInfo)
}

public struct ConnectionOptions {
    public var username: String
    public var password: String?
    public var tokens: [String] = []
    public var identity: SecIdentity?
    public var expectedFingerprint: Data?
    public var clientRelease = "Mutter 0.1.0"
    public var osName = "iOS"
    public var osVersion = ""
    public var autoReconnect = true
    public var selfMute = false
    public var selfDeaf = false

    public init(username: String, password: String? = nil) {
        self.username = username
        self.password = password
    }
}

public protocol VoiceSink: AnyObject {
    func receiveAudio(_ packet: AudioPacket)
    func setVolume(_ volume: Float, for session: UInt32)
    func voiceStreamsDidReset()
}

public final class MumbleClient {
    public let session: ServerSession
    public weak var voiceSink: VoiceSink?
    public var certificateTrust: ((CertificateTrustQuestion) async -> Bool)?
    public var didAcceptCertificate: ((ServerEndpoint, ServerCertificateInfo) -> Void)?
    /// The server changed its limit while connected. The first one arrives with `.connected`.
    public var didChangeBandwidthLimit: (@MainActor () -> Void)?
    public var onPluginData: (@MainActor (PluginDataTransmissionMessage) -> Void)?
    public var prepareMessageForDisplay: ((String) -> Void)?

    let queue = DispatchQueue(label: "mutter.mumble.client", qos: .userInteractive)
    private let messagePreparationQueue = DispatchQueue(label: "mutter.mumble.messages", qos: .userInitiated)
    private static let handshakeTimeout: TimeInterval = 30
    private static let udpTimeout: TimeInterval = 10
    var makeControl: (ServerEndpoint, SecIdentity?, DispatchQueue, @escaping ControlConnection.VerifyHandler) -> ControlTransport = ControlConnection.init
    var makeVoice: (ServerEndpoint, DispatchQueue) -> VoiceTransport = VoiceConnection.init
    private var control: ControlTransport?
    private var voice: VoiceTransport?
    private var retryVoiceAt: Date?
    private let automaticEvents: Bool
    private let now: () -> Date
    private let crypt: CryptState

    private var endpoint: ServerEndpoint?
    private var options: ConnectionOptions?
    private var serverVersion: ProtocolVersion = .unknown
    private var wireFormat: VoiceWireFormat = .legacy
    private var mySession: UInt32?
    private var isSynced = false
    /// Your messages the server has not yet confirmed, oldest first, with
    /// the timestamp of the ping sent after each.
    private(set) var undeliveredTexts: [(id: UUID, pingStamp: UInt64)] = []
    private(set) var waitingTexts: [(message: ChatMessage, text: TextMessageMessage)] = []
    private var waitingTextsWorkItem: DispatchWorkItem?
    private var selfFlagsWorkItem: DispatchWorkItem?
    private(set) var pace = ServerPace()
    /// From before a dropout, until the server has sent the channels again.
    private var channelsBefore: [UInt32: Channel] = [:]
    private var lastPingStamp: UInt64 = 0
    private var intentionalDisconnect = false
    private(set) var reconnectAttempt = 0
    private var reconnectWorkItem: DispatchWorkItem?
    private var isRestoringRoster = false
    private var usernameOverride: String?
    private var usernameInUseRetries = 0
    private var pendingCertificate: ServerCertificateInfo?
    private var handshakeTimeoutWorkItem: DispatchWorkItem?
    private var sessionGeneration = 0

    private var pingTimer: DispatchSourceTimer?
    private var talkTimer: DispatchSourceTimer?
    private var lastControlReceiveAt = Date()
    private var lastUDPReply: Date?
    private var udpProbe: (stamp: UInt64, sent: Date)?
    private var udpAvailable = false
    private var hasAskedForTunnel = false
    private var tcpPingSamples: [Double] = []
    private var udpPingSamples: [Double] = []
    private var tcpPacketsSent: UInt32 = 0
    private var frameNumber: UInt64 = 0
    private var talkers: [UInt32: Date] = [:]
    var users: [UInt32: User] = [:]
    /// How loud people are for you alone, by name, for when they or you reconnect.
    private var listening: [String: (isMuted: Bool, volume: Float)] = [:]
    /// A server can give a new arrival both the same number and the same name.
    private enum Listeners {
        case people(Set<Recipient>)
        case channel(VoiceTargetEntry, name: String)
    }
    private var voiceTarget: (id: VoiceTargetID, listeners: Listeners)? {
        didSet { registerVoiceTarget() }
    }
    private(set) var registeredTarget: VoiceTargetMessage?
    /// Where you were when the connection dropped, until the server confirms the return.
    private(set) var lostChannel: Channel?
    private(set) var mediaState: MediaState = .ready {
        didSet {
            let state = mediaState
            ui { $0.mediaState = state }
        }
    }
    var mediaReady: Bool { isSynced && mediaState == .ready }
    private(set) var connectionNumber = 0
    private var serverNumber = 0
    private var nextUserArrivalNumber = 0
    private var channels: [UInt32: Channel] = [:]

    private let network = NWPathMonitor()

    @MainActor
    public convenience init() {
        self.init(now: Date.init)
    }

    @MainActor
    init(now: @escaping () -> Date, automaticEvents: Bool = true) {
        self.automaticEvents = automaticEvents
        self.now = now
        crypt = CryptState(now: now)
        session = ServerSession()
        guard automaticEvents else { return }
        network.pathUpdateHandler = { [weak self] path in
            if path.status == .satisfied { self?.networkReturned() }
        }
        network.start(queue: queue)
    }

    deinit { network.cancel() }

    public func connect(to endpoint: ServerEndpoint, options: ConnectionOptions) {
        queue.async {
            self.teardown(keepState: false)
            self.sessionGeneration += 1
            self.serverNumber += 1
            self.endpoint = endpoint
            self.options = options
            self.intentionalDisconnect = false
            self.reconnectAttempt = 0
            self.isRestoringRoster = false
            self.listening = [:]
            self.lostChannel = nil
            self.channelsBefore = [:]
            self.usernameOverride = nil
            self.usernameInUseRetries = 0
            self.ui { session in
                session.reset()
                session.clearMessages()
                session.unreadCount = 0
                session.notices = []
                session.lastError = nil
                session.wasConnectedThisSession = false
                session.endpoint = endpoint
                session.state = .connecting
            }
            self.mediaState = .ready
            self.openControl()
        }
    }

    /// Only future handshakes use the saved credentials.
    public func replaceCredentials(for endpoint: ServerEndpoint, username: String, password: String?, tokens: [String], reconnect: Bool = false) {
        queue.async {
            guard self.endpoint?.matches(endpoint) == true, self.options?.username == username else { return }
            self.options?.password = password
            self.options?.tokens = tokens
            if reconnect { self.restartControl() }
        }
    }

    public func retryConnection() {
        queue.async {
            guard self.endpoint != nil, self.options != nil, self.control == nil else { return }
            self.restartControl()
        }
    }

    private func restartControl() {
        teardown(keepState: true)
        sessionGeneration += 1
        intentionalDisconnect = false
        reconnectAttempt = 0
        isRestoringRoster = true
        ui { session in
            session.lastError = nil
            session.state = .connecting
        }
        openControl()
    }

    public func disconnect() {
        queue.async {
            self.intentionalDisconnect = true
            self.teardown(keepState: false)
            self.sessionGeneration += 1
            self.ui { session in
                session.state = .disconnected
                session.isTransmitting = false
                session.appendNotice(.disconnected(reason: nil))
            }
        }
    }

    private func openControl() {
        guard let endpoint, let options else { return }
        connectionNumber += 1
        let control = makeControl(endpoint, options.identity, queue) { [weak self] trust, info, complete in
            self?.evaluateCertificate(trust: trust, info: info, complete: complete)
        }
        control.onEvent = { [weak self] event in self?.handleControl(event) }
        self.control = control
        startHandshakeTimeout()
        control.start()
    }

    private func startHandshakeTimeout() {
        handshakeTimeoutWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.control != nil, !self.isSynced else { return }
            self.handshakeTimeoutWorkItem = nil
            self.fail(.timeout)
        }
        handshakeTimeoutWorkItem = work
        queue.asyncAfter(deadline: .now() + Self.handshakeTimeout, execute: work)
    }

    private func pauseHandshakeTimeout() {
        handshakeTimeoutWorkItem?.cancel()
        handshakeTimeoutWorkItem = nil
    }

    private func evaluateCertificate(trust: SecTrust, info: ServerCertificateInfo, complete: @escaping (Bool) -> Void) {
        pendingCertificate = info
        let pinIfAccepted: (Bool) -> Void = { [weak self] accepted in
            if accepted { self?.options?.expectedFingerprint = info.sha256Fingerprint }
            complete(accepted)
        }
        if let question = CertificateInspector.trustQuestion(
            for: info,
            expectedFingerprint: options?.expectedFingerprint,
            systemTrusted: CertificateInspector.isSystemTrusted(trust)
        ) {
            ask(question, complete: pinIfAccepted)
        } else {
            pinIfAccepted(true)
        }
    }

    private func ask(_ question: CertificateTrustQuestion, complete: @escaping (Bool) -> Void) {
        guard let handler = certificateTrust else {
            if case .firstContact = question { complete(true) } else { complete(false) }
            return
        }
        pauseHandshakeTimeout()
        Task {
            let ok = await handler(question)
            self.queue.async { complete(ok) }
        }
    }

    private func teardown(keepState: Bool) {
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        pauseHandshakeTimeout()
        pingTimer?.cancel()
        pingTimer = nil
        talkTimer?.cancel()
        talkTimer = nil
        control?.cancel()
        control = nil
        voice?.cancel()
        voice = nil
        retryVoiceAt = nil
        udpProbe = nil
        udpAvailable = false
        hasAskedForTunnel = false
        lastUDPReply = nil
        if keepState, mediaReady {
            lostChannel = mySession.flatMap { users[$0] }.flatMap { channels[$0.channelID] }
            if lostChannel == nil { mediaState = .paused }
        }
        isSynced = false
        pace = ServerPace()
        undeliveredTexts += waitingTexts.map { ($0.message.id, 0) }
        waitingTexts = []
        while !undeliveredTexts.isEmpty {
            failOldestUndeliveredText("connection lost before the server confirmed it", canRetry: true)
        }
        mySession = nil
        talkers = [:]
        users = [:]
        registeredTarget = nil
        // Added to, because the connection can break again before every channel is back.
        channelsBefore.merge(channels) { $1 }
        channels = [:]
        frameNumber = 0
        tcpPingSamples = []
        udpPingSamples = []
        voiceSink?.voiceStreamsDidReset()
        if !keepState {
            voiceTarget = nil
            serverVersion = .unknown
            wireFormat = .legacy
        }
    }

    private func fail(_ error: ConnectionError) {
        let wasSynced = isSynced
        let reconnecting = reconnectAttempt > 0
        teardown(keepState: true)
        let canRetry = (options?.autoReconnect ?? false) && !intentionalDisconnect && (wasSynced || reconnecting)
        switch error {
        case .rejected(.usernameInUse, _) where canRetry:
            usernameInUseRetries += 1
            if usernameInUseRetries >= 2, let base = options?.username {
                usernameOverride = "\(base)\(usernameInUseRetries)"
            }
            scheduleReconnect(true, error: error)
        case .rejected, .certificateRejected, .certificateChanged:
            scheduleReconnect(false, error: error)
        default:
            scheduleReconnect(canRetry, error: error)
        }
    }

    private func scheduleReconnect(_ retry: Bool, error: ConnectionError) {
        if retry {
            reconnectAttempt += 1
            let attempt = reconnectAttempt
            let delay = min(30.0, pow(2.0, Double(attempt)))
            isRestoringRoster = true
            ui { session in
                session.lastError = error
                session.state = .reconnecting(attempt: attempt)
                session.isTransmitting = false
                session.markEveryoneQuiet()
                if attempt == 1 { session.appendNotice(.disconnected(reason: error.errorDescription)) }
            }
            let work = DispatchWorkItem { [weak self] in self?.reconnect() }
            reconnectWorkItem = work
            queue.asyncAfter(deadline: .now() + delay, execute: work)
        } else {
            ui { session in
                session.lastError = error
                session.state = .disconnected
                session.isTransmitting = false
                session.markEveryoneQuiet()
                session.appendNotice(.disconnected(reason: error.errorDescription))
            }
        }
    }

    private func reconnect() {
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        guard !intentionalDisconnect, control == nil else { return }
        ui { $0.state = .connecting }
        openControl()
    }

    /// Someone is waiting for a lost connection.
    public func reconnectNow() {
        queue.async { self.retryPendingReconnect() }
    }

    /// The phone is on a network again: try now, and soon after that, whatever the delay was.
    func networkReturned() {
        if isSynced, !udpAvailable, voice != nil { openVoice() }
        retryPendingReconnect()
    }

    private func retryPendingReconnect() {
        guard reconnectAttempt > 0 else { return }
        reconnectAttempt = 1
        if reconnectWorkItem != nil { reconnect() }
    }

    func handleControl(_ event: ControlConnection.Event) {
        switch event {
        case .ready:
            startHandshakeTimeout()
            ui { $0.state = .authenticating }
            sendHandshake()
        case .frame(let frame):
            lastControlReceiveAt = now()
            do {
                let message = try IncomingMessage.decode(type: frame.type, payload: frame.payload)
                handle(message)
            } catch {
            }
        case .failed(let error):
            if let nw = error as? NWError, case .tls(let status) = nw, status == errSSLPeerHandshakeFail || status == errSSLXCertChainInvalid || status == errSSLBadCert {
                fail(.certificateRejected)
            } else {
                fail(.network(error.localizedDescription))
            }
        case .closed:
            fail(.closedByServer)
        }
    }

    private func sendHandshake() {
        guard let options else { return }
        let version = VersionMessage(
            version: .client,
            release: options.clientRelease,
            os: options.osName,
            osVersion: options.osVersion
        )
        send(version)
        var auth = AuthenticateMessage(username: usernameOverride ?? options.username, password: options.password, tokens: options.tokens)
        auth.opus = true
        auth.clientType = 0
        send(auth)
    }

    private func send<M: ControlMessage>(_ message: M, written: (() -> Void)? = nil) {
        tcpPacketsSent &+= 1
        control?.send(ControlFraming.frame(message), written: written)
    }

    /// Ping timestamps only ever increase, so a reply confirms every text
    /// sent before its ping.
    private func nextPingStamp() -> UInt64 {
        lastPingStamp = max(nowMicros(), lastPingStamp &+ 1)
        return lastPingStamp
    }

    private func failOldestUndeliveredText(_ reason: String, canRetry: Bool = false) {
        guard !undeliveredTexts.isEmpty else { return }
        let id = undeliveredTexts.removeFirst().id
        ui { $0.updateDelivery(of: id, to: .failed(reason: reason, canRetry: canRetry)) }
    }

    private func handle(_ message: IncomingMessage) {
        switch message {
        case .version(let version):
            serverVersion = version.protocolVersion
            wireFormat = VoiceWireFormat(serverVersion: serverVersion)
            ui { session in
                session.serverInfo.version = version.protocolVersion
                session.serverInfo.release = version.release
                session.serverInfo.os = version.os
                session.serverInfo.osVersion = version.osVersion
            }

        case .reject(let reject):
            fail(.rejected(reject.type, reason: reject.reason))

        case .cryptSetup(let setup):
            handleCryptSetup(setup)

        case .codecVersion(let codec):
            if codec.opus != true {
                ui { $0.appendNotice(.info("This server does not allow Opus; voice will not work.")) }
            }

        case .channelState(let state):
            applyChannelState(state)

        case .channelRemove(let removal):
            channels[removal.channelId] = nil
            let removed = removal.channelId
            registerVoiceTarget()
            guard !isRestoringRoster else { return }
            ui { $0.channels[removed] = nil }

        case .userState(let state):
            applyUserState(state)

        case .userRemove(let removal):
            handleUserRemove(removal)

        case .serverSync(let sync):
            handleServerSync(sync)

        case .serverConfig(let config):
            ui { [didChangeBandwidthLimit] session in
                if let maxBandwidth = config.maxBandwidth {
                    session.serverInfo.maxBandwidth = maxBandwidth
                    didChangeBandwidthLimit?()
                }
                if let welcome = config.welcomeText, session.serverInfo.welcomeText == nil { session.serverInfo.welcomeText = welcome }
                if let allowHTML = config.allowHtml { session.serverInfo.allowHTML = allowHTML }
                session.serverInfo.messageLength = config.messageLength
                session.serverInfo.imageMessageLength = config.imageMessageLength
                session.serverInfo.maxUsers = config.maxUsers
                if let recordingAllowed = config.recordingAllowed { session.serverInfo.recordingAllowed = recordingAllowed }
            }

        case .suggestConfig(let suggestion):
            ui { $0.serverInfo.suggestsPushToTalk = suggestion.pushToTalk }

        case .permissionQuery(let query):
            handlePermissionQuery(query)

        case .permissionDenied(let denial):
            let text = denial.userMessage
            ui { $0.appendNotice(.permissionDenied(text)) }
            let refusesText = denial.type == .textTooLong
                || (denial.type == .permission && denial.permission == Permissions.textMessage.rawValue)
            if isSynced, lostChannel != nil, !refusesText { finishReturn(success: false) }
            if refusesText {
                failOldestUndeliveredText(text)
            }

        case .pluginDataTransmission(let plugin):
            if let handler = onPluginData {
                ui { _ in handler(plugin) }
            }

        case .textMessage(let text):
            handleTextMessage(text)

        case .ping(let ping):
            if let timestamp = ping.timestamp {
                while let oldest = undeliveredTexts.first, oldest.pingStamp <= timestamp {
                    undeliveredTexts.removeFirst()
                    ui { $0.updateDelivery(of: oldest.id, to: .delivered) }
                }
                let roundTrip = Double(nowMicros() &- timestamp) / 1000.0
                tcpPingSamples.append(roundTrip)
                if tcpPingSamples.count > 20 { tcpPingSamples.removeFirst() }
            }
            publishStats()

        case .udpTunnel(let tunnel):
            handleVoicePacket(tunnel.packet, viaTunnel: true)

        case .userList(let list):
            ui { $0.registeredUsers = list.users }

        case .userStats(let stats):
            guard let sessionID = stats.session, !isRestoringRoster else { return }
            ui { $0.users[sessionID]?.stats = stats }

        case .unhandled:
            break
        }
    }

    private func handleUserRemove(_ removal: UserRemoveMessage) {
        let name = users[removal.session]?.name ?? "Someone"
        let actorName = removal.actor.flatMap { users[$0]?.name }
        // Teardown needs our last channel even when the server kicked us.
        if removal.session != mySession {
            users[removal.session] = nil
            registerVoiceTarget()
        }
        talkers[removal.session] = nil
        let wasKicked = removal.actor != nil && actorName != nil
        if !isRestoringRoster {
            ui { session in
                session.users[removal.session] = nil
                session.onMembershipChange?()
                if session.isConnected || removal.session == session.mySession {
                    session.appendNotice(.userLeft(name: name, reason: removal.reason, wasKicked: wasKicked, wasBanned: removal.ban ?? false))
                }
            }
        }
        if removal.session == mySession {
            intentionalDisconnect = true
            let reason = removal.reason ?? (removal.ban == true ? "You were banned." : "You were kicked.")
            fail(.network(reason))
        }
    }

    private func handleServerSync(_ sync: ServerSyncMessage) {
        mySession = sync.session
        isSynced = true
        channelsBefore = [:]
        pauseHandshakeTimeout()
        reconnectAttempt = 0
        usernameInUseRetries = 0
        usernameOverride = nil
        let certificate = pendingCertificate
        if let certificate { options?.expectedFingerprint = certificate.sha256Fingerprint }
        let endpoint = self.endpoint
        let permissions = Permissions(rawValue: UInt32(truncatingIfNeeded: sync.permissions ?? 0))
        let restoredChannels: [UInt32: Channel]? = isRestoringRoster ? channels : nil
        let restoredUsers: [UInt32: User]? = isRestoringRoster ? users : nil
        let syncedConnectionNumber = connectionNumber
        isRestoringRoster = false
        returnToLostChannel()
        ui { session in
            session.connectionNumber = syncedConnectionNumber
            if let restoredChannels, let restoredUsers {
                session.replaceRoster(channels: restoredChannels, users: restoredUsers)
            }
            session.wasConnectedThisSession = true
            session.mySession = sync.session
            session.serverInfo.welcomeText = sync.welcomeText
            session.serverInfo.maxBandwidth = sync.maxBandwidth
            session.serverInfo.permissions = permissions
            session.serverCertificate = certificate
            session.lastError = nil
            session.state = .connected
            session.appendNotice(.connected)
            if let welcome = sync.welcomeText, !welcome.isEmpty {
                session.appendMessage(ChatMessage(senderSession: nil, senderName: "Server", html: welcome, scope: .system))
            }
        }
        if let certificate, let endpoint { didAcceptCertificate?(endpoint, certificate) }
        if options?.selfMute == true || options?.selfDeaf == true { sendSelfFlags() }
        registerVoiceTarget()
        startTimers()
        requestMissingBlobs()
    }

    private func handlePermissionQuery(_ query: PermissionQueryMessage) {
        guard let channelID = query.channelId else { return }
        let permissions = Permissions(rawValue: query.permissions ?? 0)
        channels[channelID]?.permissions = permissions
        guard !isRestoringRoster else { return }
        ui { session in
            if query.flush == true {
                for key in session.channels.keys { session.channels[key]?.permissions = nil }
            }
            session.channels[channelID]?.permissions = permissions
        }
    }

    private func handleCryptSetup(_ setup: CryptSetupMessage) {
        if let key = setup.key, let clientNonce = setup.clientNonce, let serverNonce = setup.serverNonce {
            if crypt.setKey(key, clientNonce: clientNonce, serverNonce: serverNonce) {
                openVoice()
            }
        } else if let serverNonce = setup.serverNonce {
            _ = crypt.setDecryptIV([UInt8](serverNonce))
        } else {
            send(CryptSetupMessage(clientNonce: Data(crypt.encryptIV)))
        }
    }

    private func applyChannelState(_ state: ChannelStateMessage) {
        guard let channelID = state.channelId else { return }
        let isKnown = channels[channelID] != nil
        var channel = channels[channelID] ?? Channel(id: channelID, parentID: nil, name: state.name ?? "")
        if let before = channelsBefore.removeValue(forKey: channelID), before.name == channel.name {
            channel.formerNames = before.formerNames
        }
        if let parent = state.parent {
            if channelID == Channel.rootID {
                channel.parentID = nil
            } else if !Channel.wouldCreateCycle(movingChannel: channelID, under: parent, in: channels) {
                channel.parentID = parent
            } else if !isKnown {
                channel.parentID = Channel.rootID
            }
        }
        if let name = state.name { channel.name = name }
        if let description = state.description {
            channel.description = description
            channel.descriptionHash = nil
        }
        if let descriptionHash = state.descriptionHash { channel.descriptionHash = descriptionHash }
        if let position = state.position { channel.position = position }
        if let temporary = state.temporary { channel.isTemporary = temporary }
        if let maxUsers = state.maxUsers { channel.maxUsers = maxUsers }
        if !state.links.isEmpty { channel.links = Set(state.links) }
        for link in state.linksAdd { channel.links.insert(link) }
        for link in state.linksRemove { channel.links.remove(link) }
        if let restricted = state.isEnterRestricted { channel.isEnterRestricted = restricted }
        if let canEnter = state.canEnter { channel.canEnter = canEnter }
        channels[channelID] = channel
        if state.name != nil { registerVoiceTarget() }
        let snapshot = channel
        guard !isRestoringRoster else { return }
        ui { session in
            var merged = snapshot
            merged.permissions = session.channels[channelID]?.permissions ?? snapshot.permissions
            session.channels[channelID] = merged
        }
    }

    func applyUserState(_ state: UserStateMessage) {
        guard let sessionID = state.session else { return }
        let isNew = users[sessionID] == nil
        var user = users[sessionID] ?? User(session: sessionID, name: state.name ?? "")
        if isNew {
            nextUserArrivalNumber += 1
            user.arrivalNumber = nextUserArrivalNumber
            if let kept = listening[user.name] {
                user.isLocallyMuted = kept.isMuted
                user.localVolume = kept.volume
            }
            voiceSink?.setVolume(user.localVolume, for: sessionID)
        }
        let previousChannel = user.channelID
        if let name = state.name { user.name = name }
        // Someone whose registration is taken away gets -1.
        if let userID = state.userId { user.userID = userID == .max ? nil : userID }
        if let channelID = state.channelId { user.channelID = channelID }
        if let muted = state.mute { user.isMuted = muted }
        if let deafened = state.deaf { user.isDeafened = deafened }
        if let suppressed = state.suppress { user.isSuppressed = suppressed }
        if let selfMuted = state.selfMute { user.isSelfMuted = selfMuted }
        if let selfDeafened = state.selfDeaf { user.isSelfDeafened = selfDeafened }
        if let priority = state.prioritySpeaker { user.isPrioritySpeaker = priority }
        if let recording = state.recording { user.isRecording = recording }
        if let comment = state.comment {
            user.comment = comment
            user.commentHash = nil
        }
        if let commentHash = state.commentHash { user.commentHash = commentHash }
        if let hash = state.hash { user.hash = hash }
        if let texture = state.texture {
            user.texture = texture
            user.textureHash = nil
        }
        if let textureHash = state.textureHash { user.textureHash = textureHash }
        for channelID in state.listeningChannelAdd { user.listeningChannels.insert(channelID) }
        for channelID in state.listeningChannelRemove { user.listeningChannels.remove(channelID) }
        users[sessionID] = user
        if isNew || state.name != nil || state.hash != nil || state.userId != nil { registerVoiceTarget() }

        let synced = isSynced
        let me = mySession
        let actorName = state.actor.flatMap { users[$0]?.name }
        let moved = state.channelId != nil && !isNew && previousChannel != user.channelID
        let movedToChannelName = moved ? (channels[user.channelID]?.name ?? "a channel") : nil
        let snapshot = user

        if !isRestoringRoster {
            ui { session in
                var merged = snapshot
                if let existing = session.users[sessionID] {
                    merged.isTalking = existing.isTalking
                    merged.talkingContext = existing.talkingContext
                    merged.isLocallyMuted = existing.isLocallyMuted
                    merged.localVolume = existing.localVolume
                    merged.stats = existing.stats
                }
                session.users[sessionID] = merged
                if isNew || moved { session.onMembershipChange?() }
                guard synced else { return }
                if isNew {
                    session.appendNotice(.userJoined(name: merged.name))
                } else if let target = movedToChannelName {
                    let myChannel = session.me?.channelID
                    let involvesMe = sessionID == me || previousChannel == myChannel || merged.channelID == myChannel
                    if involvesMe {
                        let actor = (state.actor == sessionID) ? nil : actorName
                        session.appendNotice(.userMoved(name: merged.name, toChannel: target, byActor: actor))
                    }
                }
            }
        }

        if isSynced, sessionID == mySession, let lostChannel, state.channelId == lostChannel.id,
           channels[lostChannel.id]?.name == lostChannel.name {
            finishReturn(success: true)
        }
        if state.commentHash != nil && state.comment == nil {
            send(RequestBlobMessage(sessionComment: [sessionID]))
        }
        if state.textureHash != nil && state.texture == nil {
            send(RequestBlobMessage(sessionTexture: [sessionID]))
        }
    }

    private func requestMissingBlobs() {
        let wanted = channels.values.filter { $0.descriptionHash != nil && $0.description == nil }.map { $0.id }
        if !wanted.isEmpty { send(RequestBlobMessage(channelDescription: wanted)) }
    }

    private func handleTextMessage(_ text: TextMessageMessage) {
        let senderName = text.actor.flatMap { users[$0]?.name } ?? "Server"
        let scope: MessageScope
        if let me = mySession, text.sessions.contains(me) {
            scope = .user(text.actor ?? 0)
        } else if let channelID = text.channelIds.first {
            scope = .channel(channelID)
        } else if let treeID = text.treeIds.first {
            scope = .tree(treeID)
        } else {
            scope = .system
        }
        var message = ChatMessage(senderSession: text.actor, senderName: senderName, html: text.message, scope: scope)
        message.senderArrivalNumber = text.actor.flatMap { users[$0]?.arrivalNumber }
        guard let prepare = prepareMessageForDisplay else {
            publish(message)
            return
        }
        let generation = sessionGeneration
        messagePreparationQueue.async { [weak self] in
            prepare(message.html)
            self?.queue.async {
                guard let self, self.sessionGeneration == generation else { return }
                self.publish(message)
            }
        }
    }

    private func publish(_ message: ChatMessage) {
        ui { session in
            session.appendMessage(message)
            session.appendNotice(.textMessage(id: message.id))
        }
    }

    private func openVoice() {
        guard let endpoint else { return }
        voice?.cancel()
        udpAvailable = false
        udpProbe = nil
        retryVoiceAt = now().addingTimeInterval(2 * Self.udpTimeout)
        let connection = makeVoice(endpoint, queue)
        connection.onReady = { [weak self, weak connection] in
            guard let self, let connection, self.voice === connection else { return }
            self.sendUDPPing()
        }
        connection.onDatagram = { [weak self, weak connection] data in
            guard let self, let connection, self.voice === connection else { return }
            self.handleDatagram(data)
        }
        connection.onFailure = { [weak self, weak connection] _ in
            guard let self, let connection, self.voice === connection else { return }
            self.voice = nil
            connection.cancel()
            self.udpAvailable = false
            self.udpProbe = nil
            self.lastUDPReply = nil
            self.retryVoiceAt = self.now().addingTimeInterval(5)
            self.ui { $0.stats.isUsingUDP = false }
            self.askForTunnel()
        }
        voice = connection
        connection.start()
    }

    private func handleDatagram(_ data: Data) {
        guard let plain = crypt.decrypt(data) else {
            requestResyncIfNeeded()
            return
        }
        handleVoicePacket(plain, viaTunnel: false)
    }

    private func requestResyncIfNeeded() {
        let time = now()
        guard crypt.isValid, time.timeIntervalSince(crypt.lastGood) > 5,
              time.timeIntervalSince(crypt.lastRequest) > 5 else { return }
        crypt.markResyncRequested()
        send(CryptSetupMessage())
    }

    private func handleVoicePacket(_ data: Data, viaTunnel: Bool) {
        guard let packet = VoiceCodec.decode(data, format: wireFormat) else { return }
        switch packet {
        case .ping(let ping):
            guard !viaTunnel, let probe = udpProbe, probe.stamp == ping.timestamp else { return }
            let time = now()
            let elapsed = time.timeIntervalSince(probe.sent)
            guard (0..<Self.udpTimeout).contains(elapsed) else { return }
            udpProbe = nil
            lastUDPReply = time
            retryVoiceAt = nil
            hasAskedForTunnel = false
            udpPingSamples.append(elapsed * 1000)
            if udpPingSamples.count > 20 { udpPingSamples.removeFirst() }
            if !udpAvailable {
                udpAvailable = true
                ui { $0.stats.isUsingUDP = true }
            }
        case .audio(let audio):
            guard let sender = audio.senderSession, let user = users[sender] else { return }
            if user.isLocallyMuted { return }
            voiceSink?.receiveAudio(audio)
            noteTalking(sender, context: audio.context, ended: audio.isTerminator)
        }
    }

    private func noteTalking(_ sender: UInt32, context: AudioContext, ended: Bool) {
        let wasTalking = talkers[sender] != nil
        if ended {
            talkers[sender] = nil
            if wasTalking {
                ui { session in
                    session.users[sender]?.isTalking = false
                }
            }
            return
        }
        talkers[sender] = Date()
        if !wasTalking {
            ui { session in
                session.users[sender]?.isTalking = true
                session.users[sender]?.talkingContext = context
            }
        }
    }

    private func sweepTalkers() {
        let cutoff = Date().addingTimeInterval(-0.4)
        let stale = talkers.filter { $0.value < cutoff }.map { $0.key }
        guard !stale.isEmpty else { return }
        for sessionID in stale { talkers[sessionID] = nil }
        ui { session in
            for id in stale {
                session.users[id]?.isTalking = false
            }
        }
    }

    func canSendAudio(to target: VoiceTargetID, connection: Int?) -> Bool {
        guard mediaReady, connection == nil || connection == connectionNumber else { return false }
        return target == .normal || target == .serverLoopback || registeredTarget?.id == UInt32(target.rawValue)
    }

    public func sendAudio(opus: Data, frameCount: Int, isTerminator: Bool, target: VoiceTargetID = .normal, connection: Int? = nil) {
        queue.async {
            guard self.canSendAudio(to: target, connection: connection) else { return }
            var packet = AudioPacket()
            packet.target = target
            packet.frameNumber = self.frameNumber
            packet.opusData = opus
            packet.isTerminator = isTerminator
            self.frameNumber &+= UInt64(max(1, frameCount))
            let encoded = VoiceCodec.encodeAudio(packet, format: self.wireFormat)
            if self.udpAvailable, let voice = self.voice, let encrypted = self.crypt.encrypt(encoded) {
                voice.send(encrypted)
            } else {
                self.send(UDPTunnelMessage(packet: encoded))
            }
        }
    }

    public func sendPluginData(to receivers: [UInt32], dataId: String, data: Data) {
        guard !receivers.isEmpty, data.count <= PluginDataTransmissionMessage.maxDataLength else { return }
        queue.async {
            guard self.mediaReady else { return }
            self.send(PluginDataTransmissionMessage(receiverSessions: receivers, dataId: dataId, data: data))
        }
    }

    public func setTransmitting(_ on: Bool) {
        ui { $0.isTransmitting = on }
    }

    private func sendUDPPing() {
        guard crypt.isValid, let voice else { return }
        let ping = UDPPing(timestamp: nextPingStamp())
        if let encrypted = crypt.encrypt(VoiceCodec.encodePing(ping, format: wireFormat)) {
            udpProbe = (ping.timestamp, now())
            voice.send(encrypted)
        }
    }

    private func startTimers() {
        lastControlReceiveAt = now()
        lastUDPReply = lastControlReceiveAt
        guard automaticEvents else { return }
        pingTimer?.cancel()
        let pingSource = DispatchSource.makeTimerSource(queue: queue)
        pingSource.schedule(deadline: .now() + 1, repeating: 5.0)
        pingSource.setEventHandler { [weak self] in self?.tick() }
        pingSource.resume()
        pingTimer = pingSource

        talkTimer?.cancel()
        let talkSource = DispatchSource.makeTimerSource(queue: queue)
        talkSource.schedule(deadline: .now() + 0.25, repeating: 0.25)
        talkSource.setEventHandler { [weak self] in self?.sweepTalkers() }
        talkSource.resume()
        talkTimer = talkSource
    }

    /// A ping carrying this connection's statistics, which the server
    /// records from every ping it gets.
    private func makePing() -> PingMessage {
        var ping = PingMessage(timestamp: nextPingStamp())
        ping.good = crypt.good
        ping.late = crypt.late
        ping.lost = crypt.lost
        ping.resync = crypt.resync
        ping.udpPackets = voice?.packetsSent ?? 0
        ping.tcpPackets = tcpPacketsSent
        ping.udpPingAvg = Float(average(udpPingSamples))
        ping.udpPingVar = Float(variance(udpPingSamples))
        ping.tcpPingAvg = Float(average(tcpPingSamples))
        ping.tcpPingVar = Float(variance(tcpPingSamples))
        return ping
    }

    func tick() {
        send(makePing())

        let time = now()
        if isSynced, time.timeIntervalSince(lastControlReceiveAt) > 20 {
            fail(.timeout)
            return
        }

        if time.timeIntervalSince(lastUDPReply ?? .distantPast) > Self.udpTimeout {
            if udpAvailable {
                udpAvailable = false
                udpProbe = nil
                retryVoiceAt = time.addingTimeInterval(2 * Self.udpTimeout)
                ui { session in
                    session.stats.isUsingUDP = false
                    session.appendNotice(.info("UDP is blocked on this network. Voice is tunnelled over TCP."))
                }
            }
            askForTunnel()
        }

        if isSynced, let retryVoiceAt, time >= retryVoiceAt { openVoice() }
        else { sendUDPPing() }
        if udpAvailable { requestResyncIfNeeded() }
        publishStats()
    }

    /// The server keeps sending a client its voice over UDP until that client
    /// tunnels a packet itself. Someone who only listens would hear nothing, so
    /// tunnel a ping, which the server does not pass on to anyone. It then stays
    /// on TCP until that client speaks, so this waits until UDP is surely gone.
    private func askForTunnel() {
        guard isSynced, !hasAskedForTunnel else { return }
        hasAskedForTunnel = true
        send(UDPTunnelMessage(packet: VoiceCodec.encodePing(UDPPing(timestamp: nowMicros()), format: wireFormat)))
    }

    private func publishStats() {
        var stats = ConnectionStats()
        stats.tcpPingAverageMs = average(tcpPingSamples)
        stats.udpPingAverageMs = average(udpPingSamples)
        stats.udpGood = crypt.good
        stats.udpLate = crypt.late
        stats.udpLost = crypt.lost
        stats.isUsingUDP = udpAvailable
        stats.bytesIn = (control?.bytesIn ?? 0) &+ (voice?.bytesIn ?? 0)
        stats.bytesOut = (control?.bytesOut ?? 0) &+ (voice?.bytesOut ?? 0)
        ui { $0.stats = stats }
    }

    private func average(_ values: [Double]) -> Double {
        values.isEmpty ? 0 : values.reduce(0, +) / Double(values.count)
    }

    private func variance(_ values: [Double]) -> Double {
        guard values.count > 1 else { return 0 }
        let mean = average(values)
        return values.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(values.count - 1)
    }

    private func nowMicros() -> UInt64 {
        DispatchTime.now().uptimeNanoseconds / 1000
    }

    private func sendUserState(session: UInt32, _ configure: (inout UserStateMessage) -> Void) {
        var state = UserStateMessage()
        state.session = session
        configure(&state)
        pace.spend()
        send(state)
    }

    private func updateSelf(_ configure: @escaping (inout UserStateMessage) -> Void) {
        queue.async {
            guard let me = self.mySession else { return }
            self.sendUserState(session: me, configure)
        }
    }

    private func updateUser(_ session: UInt32, _ configure: @escaping (inout UserStateMessage) -> Void) {
        queue.async { self.sendUserState(session: session, configure) }
    }

    private func sendChannelState(_ configure: @escaping (inout ChannelStateMessage) -> Void) {
        queue.async {
            var change = ChannelStateMessage()
            configure(&change)
            self.send(change)
        }
    }

    public func join(channel channelID: UInt32) {
        updateSelf { $0.channelId = channelID }
    }

    public func setSelfMute(_ muted: Bool) {
        queue.async {
            self.options?.selfMute = muted
            if !muted { self.options?.selfDeaf = false }
            self.sendSelfFlags()
        }
    }

    public func setSelfDeaf(_ deaf: Bool) {
        queue.async {
            self.options?.selfDeaf = deaf
            if deaf { self.options?.selfMute = true }
            self.sendSelfFlags()
        }
    }

    /// Until the server has answered with the change. Someone who unmutes and stays muted there talks to nobody.
    private func sendSelfFlags(tries: Int = 5) {
        selfFlagsWorkItem?.cancel()
        guard let options, let mySession else { return }
        let isSent = pace.left() > 0
        if isSent {
            sendUserState(session: mySession) { state in
                state.selfMute = options.selfMute || options.selfDeaf
                state.selfDeaf = options.selfDeaf
            }
        }
        let work = DispatchWorkItem { [weak self] in
            if isSent { self?.confirmSelfFlags(tries: tries - 1) } else { self?.sendSelfFlags(tries: tries) }
        }
        selfFlagsWorkItem = work
        queue.asyncAfter(deadline: .now() + (isSent ? 2 : ServerPace.interval), execute: work)
    }

    func confirmSelfFlags(tries: Int) {
        guard tries > 0, let options, let me = mySession.flatMap({ users[$0] }) else { return }
        guard me.isSelfMuted != (options.selfMute || options.selfDeaf) || me.isSelfDeafened != options.selfDeaf else { return }
        sendSelfFlags(tries: tries)
    }

    /// After a dropout the server puts anyone it has not registered in its default channel, where they
    /// would go on talking to other people. It reuses the numbers of channels that are gone.
    private func returnToLostChannel() {
        guard let lostChannel else { return }
        guard let mySession, channels[lostChannel.id]?.name == lostChannel.name else {
            finishReturn(success: false)
            return
        }
        if users[mySession]?.channelID == lostChannel.id {
            finishReturn(success: true)
            return
        }
        mediaState = .restoring
        sendUserState(session: mySession) { $0.channelId = lostChannel.id }
        let attempt = connectionNumber
        queue.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self, self.isSynced, self.connectionNumber == attempt, self.mediaState == .restoring else { return }
            self.finishReturn(success: false)
        }
    }

    private func finishReturn(success: Bool) {
        lostChannel = nil
        mediaState = success ? .ready : .paused
    }

    public func resumeMedia(in channel: Channel, connection: Int) {
        queue.async {
            guard self.isSynced, self.connectionNumber == connection, self.mediaState == .paused,
                  let me = self.mySession, self.users[me]?.channelID == channel.id,
                  self.channels[channel.id]?.name == channel.name else { return }
            self.mediaState = .ready
        }
    }

    public func setComment(_ comment: String) {
        updateSelf { $0.comment = comment }
    }

    public func setRecording(_ on: Bool) {
        updateSelf { $0.recording = on }
    }

    public func setPrioritySpeaker(session: UInt32, on: Bool) {
        updateUser(session) { $0.prioritySpeaker = on }
    }

    public func setListening(channel channelID: UInt32, listening: Bool) {
        updateSelf { state in
            if listening {
                state.listeningChannelAdd = [channelID]
            } else {
                state.listeningChannelRemove = [channelID]
            }
        }
    }

    public func registerSelf() {
        updateSelf { $0.userId = 0 }
    }

    public func moveUser(session: UInt32, to channelID: UInt32) {
        updateUser(session) { $0.channelId = channelID }
    }

    public func serverMute(session: UInt32, mute: Bool) {
        updateUser(session) { $0.mute = mute }
    }

    public func serverDeafen(session: UInt32, deaf: Bool) {
        updateUser(session) { state in
            state.deaf = deaf
            if deaf { state.mute = true }
        }
    }

    public func kick(session: UInt32, reason: String, ban: Bool) {
        queue.async {
            self.send(UserRemoveMessage(session: session, reason: reason, ban: ban))
        }
    }

    public func sendText(html: String, to scope: MessageScope, recipientArrivalNumber: Int?,
                         channelName: String? = nil, connectionNumber expectedConnectionNumber: Int? = nil,
                         completion: (@MainActor (Bool) -> Void)? = nil) {
        queue.async {
            let outcome = self.postText(html: html, to: scope, recipientArrivalNumber: recipientArrivalNumber,
                                        channelName: channelName, connectionNumber: expectedConnectionNumber)
            self.ui { session in
                switch outcome {
                case .posted: break
                case .notConnected:
                    session.appendNotice(.info("Not connected — message not sent."))
                case .destinationChanged:
                    session.appendNotice(.info("The destination or connection changed. Message not sent."))
                }
                completion?(outcome == .posted)
            }
        }
    }

    /// A fresh arrival with the same name is only a candidate. The sender must confirm it.
    @MainActor
    public func retryRecipient(for message: ChatMessage) -> User? {
        guard case .user = message.scope, let name = message.recipientName else { return nil }
        let matches = session.users.values.filter { $0.name == name && $0.session != session.mySession }
        return matches.count == 1 ? matches.first : nil
    }

    /// Sends a message the connection lost again, as a new message at the
    /// bottom with fresh ticks. The failed one leaves the list at once, so a
    /// second tap finds nothing to send. If the connection has gone again by
    /// the time it would be sent, the failed message goes back where it was.
    @MainActor
    public func retry(_ message: ChatMessage, confirming recipient: User? = nil) {
        if let recipient {
            guard let current = retryRecipient(for: message), current.session == recipient.session,
                  current.arrivalNumber == recipient.arrivalNumber else {
                session.appendNotice(.info("That person left. Try again when they return."))
                return
            }
        }
        guard message.delivery?.canRetry == true, session.isConnected,
              let index = session.removeMessage(id: message.id) else { return }
        queue.async {
            guard message.serverNumber == self.serverNumber else { return }
            let destination = recipient.map { MessageScope.user($0.session) } ?? message.scope
            let outcome = self.postText(html: message.html, to: destination,
                                        recipientArrivalNumber: recipient?.arrivalNumber ?? message.recipientArrivalNumber,
                                        channelName: message.channelName)
            guard outcome != .posted else { return }
            self.ui { session in
                session.insertMessage(message, at: index)
                guard outcome == .destinationChanged else { return }
                if case .user = message.scope {
                    session.appendNotice(.info("That person left — choose them again to send this."))
                } else {
                    session.appendNotice(.info("That channel is gone — message not sent."))
                }
            }
        }
    }

    enum TextPostOutcome {
        case posted
        case notConnected
        case destinationChanged
    }

    func postText(html: String, to scope: MessageScope, recipientArrivalNumber: Int? = nil, channelName expectedChannelName: String? = nil, connectionNumber expectedConnectionNumber: Int? = nil) -> TextPostOutcome {
        let text: TextMessageMessage
        var channel: Channel?
        switch scope {
        case .channel(let id):
            text = TextMessageMessage(message: html, channelIds: [id])
            channel = channels[id]
        case .tree(let id):
            text = TextMessageMessage(message: html, treeIds: [id])
            channel = channels[id]
        case .user(let id): text = TextMessageMessage(message: html, sessions: [id])
        case .system: return .posted
        }
        guard isSynced, control != nil else { return .notConnected }
        if let expectedConnectionNumber, expectedConnectionNumber != connectionNumber { return .destinationChanged }
        guard isStillThere(scope, channelName: expectedChannelName, recipientArrivalNumber: recipientArrivalNumber) else {
            return .destinationChanged
        }
        let myName = mySession.flatMap { users[$0]?.name } ?? "Me"
        var message = ChatMessage(senderSession: mySession, senderName: myName, html: html, scope: scope, isOwn: true)
        message.delivery = .sending
        if case .user(let id) = scope {
            message.recipientArrivalNumber = recipientArrivalNumber
            message.recipientName = users[id]?.name
        }
        message.channelName = channel?.name
        message.senderArrivalNumber = mySession.flatMap { users[$0]?.arrivalNumber }
        message.serverNumber = serverNumber
        ui { $0.appendMessage(message) }
        waitingTexts.append((message, text))
        sendWaitingTexts()
        return .posted
    }

    private func isStillThere(_ scope: MessageScope, channelName: String?, recipientArrivalNumber: Int?) -> Bool {
        switch scope {
        case .channel(let id), .tree(let id):
            return channelName == nil || channels[id]?.goes(by: channelName) == true
        case .user(let id):
            guard let recipientArrivalNumber, let recipient = users[id] else { return false }
            return recipient.arrivalNumber == recipientArrivalNumber
        case .system:
            return true
        }
    }

    func sendWaitingTexts() {
        waitingTextsWorkItem?.cancel()
        while let (message, text) = waitingTexts.first {
            // It may have waited, and the channel or the person can be gone by now.
            guard isStillThere(message.scope, channelName: message.channelName, recipientArrivalNumber: message.recipientArrivalNumber) else {
                waitingTexts.removeFirst()
                ui { $0.updateDelivery(of: message.id, to: .failed(reason: "no longer there", canRetry: false)) }
                continue
            }
            // The last one is kept for a mute change.
            guard pace.spend(keeping: 1) else { break }
            waitingTexts.removeFirst()
            sendNow(text, id: message.id)
        }
        guard !waitingTexts.isEmpty else { return }
        let work = DispatchWorkItem { [weak self] in self?.sendWaitingTexts() }
        waitingTextsWorkItem = work
        queue.asyncAfter(deadline: .now() + ServerPace.interval, execute: work)
    }

    private func sendNow(_ text: TextMessageMessage, id: UUID) {
        send(text) { [weak self] in
            guard let self, self.undeliveredTexts.contains(where: { $0.id == id }) else { return }
            self.ui { session in
                if session.messages.last(where: { $0.id == id })?.delivery == .sending {
                    session.updateDelivery(of: id, to: .sent)
                }
            }
        }
        // Mumble has no delivery receipts. The server handles a
        // connection's messages in order, so the reply to this ping means
        // it has accepted and relayed the text, or refused it first.
        let ping = makePing()
        undeliveredTexts.append((id, ping.timestamp ?? 0))
        send(ping)
    }

    public func createChannel(name: String, parent: UInt32, temporary: Bool) {
        sendChannelState { change in
            change.parent = parent
            change.name = name
            change.temporary = temporary
        }
    }

    public func removeChannel(_ id: UInt32) {
        queue.async { self.send(ChannelRemoveMessage(channelId: id)) }
    }

    public func renameChannel(_ id: UInt32, name: String) {
        sendChannelState { change in
            change.channelId = id
            change.name = name
        }
    }

    public func requestPermissions(channel id: UInt32) {
        queue.async { self.send(PermissionQueryMessage(channelId: id)) }
    }

    public func requestStats(session: UInt32) {
        queue.async { self.send(UserStatsMessage(session: session)) }
    }

    public func requestRegisteredUsers() {
        queue.async { self.send(UserListMessage()) }
    }

    public func renameRegisteredUser(id: UInt32, name: String) {
        queue.async {
            var list = UserListMessage()
            list.users = [RegisteredUser(userId: id, name: name)]
            self.send(list)
        }
    }

    public func removeRegisteredUser(id: UInt32) {
        queue.async {
            var list = UserListMessage()
            list.users = [RegisteredUser(userId: id)]
            self.send(list)
            self.ui { session in session.registeredUsers.removeAll { $0.userId == id } }
        }
    }

    public func clearVoiceTarget() {
        queue.async { self.voiceTarget = nil }
    }

    /// Reaches this channel and nobody once it is gone.
    public func setVoiceTarget(_ id: VoiceTargetID, channel: UInt32, named name: String, links: Bool, children: Bool) {
        queue.async {
            self.voiceTarget = (id, .channel(VoiceTargetEntry(channelId: channel, links: links, children: children), name: name))
        }
    }

    /// Follows these people as they leave and come back, until the target is set again.
    public func setVoiceTarget(_ id: VoiceTargetID, people: Set<String>) {
        queue.async {
            let targets = self.sessions(of: people).compactMap { self.users[$0].map(Recipient.init) }
            self.voiceTarget = (id, .people(Set(targets)))
        }
    }

    public func setVoiceTarget(_ id: VoiceTargetID, recipients: Set<Recipient>) {
        queue.async { self.voiceTarget = (id, .people(recipients)) }
    }

    func sessions(of people: Set<String>) -> [UInt32] {
        users.values.filter { $0.session != mySession && people.contains($0.name) }.map(\.session).sorted()
    }

    private func resolve(_ listeners: Listeners) -> VoiceTargetEntry? {
        switch listeners {
        case .people(let people):
            let selected = users.values.filter { user in
                user.session != mySession && people.contains { $0.matches(user) }
            }
            return selected.isEmpty ? nil : VoiceTargetEntry(sessions: selected.map(\.session).sorted())
        case .channel(let channel, let name):
            let isStillThere = channel.channelId.flatMap { channels[$0] }?.goes(by: name)
            return isStillThere == true ? channel : nil
        }
    }

    private func registerVoiceTarget() {
        guard isSynced else { return }
        let next: VoiceTargetMessage? = voiceTarget.flatMap { choice in
            guard (1...30).contains(choice.id.rawValue), let entry = resolve(choice.listeners) else { return nil }
            return VoiceTargetMessage(id: UInt32(choice.id.rawValue), targets: [entry])
        }
        Self.updateVoiceTarget(from: registeredTarget, to: next) { send($0) }
        registeredTarget = next
    }

    static func updateVoiceTarget(from old: VoiceTargetMessage?, to next: VoiceTargetMessage?, send: (VoiceTargetMessage) -> Void) {
        if let next, next.id != old?.id || next.targets != old?.targets { send(next) }
        if let old, old.id != next?.id { send(VoiceTargetMessage(id: old.id, targets: [])) }
    }

    public func setLocalMute(session: UInt32, muted: Bool) {
        setListening(session: session, muted: muted)
    }

    public func setLocalVolume(session: UInt32, volume: Float) {
        setListening(session: session, volume: volume)
    }

    private func setListening(session: UInt32, muted: Bool? = nil, volume: Float? = nil) {
        queue.async {
            guard let user = self.users[session] else { return }
            let isMuted = muted ?? user.isLocallyMuted
            let level = volume ?? user.localVolume
            self.users[session]?.isLocallyMuted = isMuted
            self.users[session]?.localVolume = level
            self.listening[user.name] = (isMuted, level)
            self.voiceSink?.setVolume(level, for: session)
            self.ui {
                $0.users[session]?.isLocallyMuted = isMuted
                $0.users[session]?.localVolume = level
            }
        }
    }

    private func ui(_ body: @escaping @MainActor (ServerSession) -> Void) {
        let session = self.session
        DispatchQueue.main.async {
            MainActor.assumeIsolated { body(session) }
        }
    }
}
#endif
