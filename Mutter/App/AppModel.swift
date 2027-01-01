import Foundation
import SwiftUI
import Observation
import UserNotifications
import MumbleProtocol
import MumbleClient

struct TrustPrompt: Identifiable {
    let id: UUID
    let question: CertificateTrustQuestion
    let respond: (Bool) -> Void
}

@MainActor
@Observable
final class AppModel {
    static weak var shared: AppModel?

    let settings = AppSettings()
    let servers = ServerStore()
    let client: MumbleClient
    let audio = AudioEngine()
    let screenShare: ScreenShareModel
    let screenSharer: ScreenSharer

    private(set) var identities: [ClientIdentity] = IdentityStore.shared.identities
    private(set) var unavailableIdentityIDs: Set<UUID> = AppModel.unavailableIdentities(in: IdentityStore.shared.identities)
    private(set) var activeServer: SavedServer?
    var isSessionMinimized = false
    private(set) var whisperTarget: WhisperTarget?
    private var whisperID: VoiceTargetID = .normal
    var isWhisperMode = false { didSet { syncTransmitTarget() } }
    private(set) var isWhisperHeld = false

    @ObservationIgnored private let liveActivity = VoiceActivityController()
    @ObservationIgnored private let remote = RemoteCommands()
    @ObservationIgnored private var presenceTimer: Timer?
    var trustPrompt: TrustPrompt?
    var toast: SessionNotice?
    var pendingChatScope: MessageScope?
    private(set) var pendingDirectRecipientArrivalNumber: Int?
    private var automaticChatChannel = false
    var chatDraft = "" {
        didSet {
            if (chatDraft.isEmpty && automaticChatChannel) || (!chatDraft.isEmpty && chatScope == nil) {
                selectChatScope(nil)
            }
        }
    }
    private(set) var chatScope: MessageScope?
    private(set) var chatDirectRecipientArrivalNumber: Int?
    /// The server can give a channel's number to another one.
    private(set) var chatScopeChannelName: String?
    private(set) var chatScopeConnectionNumber = 0
    var collapsedChannels: [UUID: Set<UInt32>] = [:]
    var connectionProblem: String?

    @ObservationIgnored private var toastTask: Task<Void, Never>?
    @ObservationIgnored private var handledNoticeTotal = 0
    @ObservationIgnored private var isHoldingToTalk = false

    var session: ServerSession { client.session }

    init() {
        client = MumbleClient()
        let viewer = ScreenShareModel(client: client)
        screenShare = viewer
        screenSharer = ScreenSharer(client: client, sender: viewer.sender) { viewer.makeConfiguration() }
        client.voiceSink = audio
        session.onStateChange = { [weak self] state in self?.sessionStateDidChange(state) }
        session.onMembershipChange = { [weak self] in
            guard let self else { return }
            screenSharer.followMembership()
            if !screenShare.shares.isEmpty { screenShare.pruneDepartedSharers() }
        }
        session.onMediaChange = { [weak self] connection in
            self?.audio.mediaConnection = connection
            self?.refreshPresence(immediate: true)
        }
        client.prepareMessageForDisplay = { html in HTMLText.prepareInBackground(html) }
        AppModel.shared = self
        client.onPluginData = { [weak self] plugin in
            guard plugin.dataId == RTCSignal.dataId else { return }
            self?.screenShare.handle(plugin)
        }
        screenShare.onSharerMessage = { [weak self] message, session in
            self?.screenSharer.handle(message, from: session)
        }

        client.certificateTrust = { [weak self] question in
            await withCheckedContinuation { continuation in
                Task { @MainActor in
                    guard let self else {
                        continuation.resume(returning: false)
                        return
                    }
                    self.trustPrompt?.respond(false)
                    let promptID = UUID()
                    var hasAnswered = false
                    self.trustPrompt = TrustPrompt(id: promptID, question: question) { ok in
                        guard !hasAnswered else { return }
                        hasAnswered = true
                        if self.trustPrompt?.id == promptID { self.trustPrompt = nil }
                        continuation.resume(returning: ok)
                    }
                }
            }
        }
        client.didChangeBandwidthLimit = { [weak self] in self?.applyAudioSettings() }
        client.didAcceptCertificate = { [weak self] endpoint, info in
            Task { @MainActor in
                self?.servers.setFingerprint(info.sha256Fingerprint, for: endpoint)
            }
        }
        let client = self.client
        audio.onEncodedPacket = { data, frames, terminator, target, connection in
            client.sendAudio(opus: data, frameCount: frames, isTerminator: terminator, target: target, connection: connection)
        }
        audio.onTransmitChanged = { [weak self] on in
            Task { @MainActor in
                guard let self else { return }
                self.client.setTransmitting(on)
                if self.settings.hapticsOnTransmit && self.settings.transmitMode == .voiceActivity {
                    Haptics.impact(.light)
                }
                self.refreshPresence()
            }
        }
        IntentBridge.shared.handler = { [weak self] action in
            guard let self else { return }
            switch action {
            case .microphone(let action): self.applyMute(action)
            case .toggleDeafen: self.toggleDeafen()
            case .toggleTalk: self.applyTalk(.toggle)
            case .disconnect:
                self.disconnect()
                return
            }
            // The lock screen redraws the button when the intent returns, so
            // hand it the new state first rather than on the next refresh.
            await self.refreshPresence(immediate: true)?.value
        }
        remote.onCommand = { [weak self] action in
            guard let self else { return }
            switch self.settings.headsetButtonAction {
            case .toggleMute: self.applyMute(action)
            case .toggleTalk: self.applyTalk(action)
            case .nothing: return
            }
            self.refreshPresence(immediate: true)
        }
        applyAudioSettings()
    }

    func saveServer(_ server: SavedServer, password: String, connect: Bool) -> Bool {
        // Save & connect compares the new credentials with the ones used to join.
        if connect { return servers.save(server, password: password) }
        return servers.save(server, password: password, defaultUsername: settings.defaultUsername,
                            defaultIdentityID: settings.defaultIdentityID, updating: &activeServer, client: client)
    }

    func connect(_ server: SavedServer) {
        let target = servers.connectionTarget(server, defaultUsername: settings.defaultUsername,
                                              defaultIdentityID: settings.defaultIdentityID)
        let action = target.joinAction(current: activeServer, state: session.state, lost: isShowingLostSession)
        let replacing = session.state.isActive && activeServer?.sameAccount(as: target) == true
        if action != .connect || replacing {
            activeServer = target
            if action == .connect { stopTalking() }
            client.replaceCredentials(for: target.endpoint, username: target.username,
                                      password: servers.password(for: target), tokens: target.tokens,
                                      reconnect: action == .connect)
            isSessionMinimized = false
            if action == .retry { retryConnection() }
            if action == .reconnect { client.reconnectNow() }
            return
        }
        var options = servers.connectionOptions(for: target)
        options.osVersion = UIDevice.current.systemVersion
        options.clientRelease = "Mutter \(Bundle.main.shortVersion ?? "0.1")"
        options.selfDeaf = settings.rememberedSelfDeaf
        options.selfMute = settings.rememberedSelfMute || settings.rememberedSelfDeaf
        if let identityID = target.identityID,
           let identity = identities.first(where: { $0.id == identityID }) {
            guard let secIdentity = IdentityStore.shared.secIdentity(for: identity) else {
                reloadIdentities()
                connectionProblem = "The certificate “\(identity.name)” isn’t on this device. Import it again or choose another certificate for this server."
                return
            }
            options.identity = secIdentity
        } else if server.identityID != nil {
            connectionProblem = "The certificate chosen for this server was deleted. Edit the server to choose another one."
            return
        }
        let isSameServer = activeServer?.id == target.id && activeServer?.endpoint.matches(target.endpoint) == true
        if !isSameServer {
            chatDraft = ""
            selectChatScope(nil)
            pendingChatScope = nil
            pendingDirectRecipientArrivalNumber = nil
            setWhisperTarget(nil)
        }
        activeServer = target
        collapsedChannels[target.id] = collapsedChannels[target.id] ?? []
        isSessionMinimized = false
        stopTalking()
        endShares()
        client.connect(to: target.endpoint, options: options)
        whisperTarget?.register(whisperID, with: client)
    }

    func quickConnect(host: String, port: UInt16, username: String) {
        let endpoint = ServerEndpoint(host: host, port: port)
        connect(servers.quickConnectServer(for: endpoint, username: username, defaultUsername: settings.defaultUsername))
    }

    var isShowingLostSession: Bool {
        activeServer != nil
            && session.state == .disconnected
            && session.lastError != nil
            && session.wasConnectedThisSession
    }

    func retryConnection() {
        guard isShowingLostSession else { return }
        client.retryConnection()
    }

    func disconnect() {
        trustPrompt?.respond(false)
        client.disconnect()
        audio.stop()
        activeServer = nil
        whisperTarget = nil
        isWhisperMode = false
        stopPresence()
    }

    private func sessionStateDidChange(_ state: ConnectionState) {
        DiagnosticsLog.shared.add("connection", "state → \(state)\(session.lastError.map { " (\($0))" } ?? "")")
        switch state {
        case .connected:
            guard let server = activeServer else { return }
            servers.markConnected(server.id)
            // A reconnect has used whatever was saved since.
            let saved = servers.connectionTarget(server, defaultUsername: settings.defaultUsername,
                                                 defaultIdentityID: settings.defaultIdentityID)
            if saved.sameAccount(as: server) { activeServer = saved }
            applyAudioSettings()
            applyShareSettings()
            screenSharer.prepare()
            audio.start()
            applyKeepScreenAwake()
            requestNotificationPermission()
            startPresence()
        case .connecting, .reconnecting:
            endShares()
        case .disconnected:
            stopTalking()
            audio.stop()
            screenSharer.shutDown()
            screenShare.reset()
            UIApplication.shared.isIdleTimerDisabled = false
            stopPresence()
        default:
            break
        }
    }

    /// The next connection may be another server, and has other people behind the same numbers.
    private func endShares() {
        screenSharer.stop()
        screenShare.reset()
    }

    func requestDirectMessage(to recipient: User) {
        pendingDirectRecipientArrivalNumber = recipient.arrivalNumber
        pendingChatScope = .user(recipient.session)
    }

    func applyPendingChatScope() {
        guard let pending = pendingChatScope else { return }
        let recipientArrivalNumber = pendingDirectRecipientArrivalNumber
        pendingChatScope = nil
        pendingDirectRecipientArrivalNumber = nil
        selectChatScope(pending, recipientArrivalNumber: recipientArrivalNumber)
    }

    func selectChatScope(_ scope: MessageScope?, recipientArrivalNumber: Int? = nil) {
        automaticChatChannel = scope == nil && !chatDraft.isEmpty
        let destination = automaticChatChannel ? MessageScope.channel(session.me?.channelID ?? Channel.rootID) : scope
        chatScope = destination
        if case .user = scope {
            chatDirectRecipientArrivalNumber = recipientArrivalNumber
        } else {
            chatDirectRecipientArrivalNumber = nil
        }
        chatScopeChannelName = destination.flatMap { session.channel(of: $0)?.name }
        chatScopeConnectionNumber = session.connectionNumber
    }

    func isDirectRecipientPresent(session recipientSession: UInt32, arrivalNumber: Int?, connectionNumber: Int) -> Bool {
        guard let arrivalNumber, connectionNumber == session.connectionNumber,
              let recipient = session.users[recipientSession] else { return false }
        return recipient.arrivalNumber == arrivalNumber
    }

    var isChatDestinationAvailable: Bool {
        guard let chatScope else { return true }
        guard case .user(let recipientSession) = chatScope else {
            return session.channel(of: chatScope)?.goes(by: chatScopeChannelName) == true
        }
        return isDirectRecipientPresent(session: recipientSession, arrivalNumber: chatDirectRecipientArrivalNumber, connectionNumber: chatScopeConnectionNumber)
    }

    func setBackgrounded(_ backgrounded: Bool) {
        guard session.state.isActive, !backgrounded else { return }
        audio.ensureRunning()
    }

    func applyShareSettings() {
        let url = settings.turnURL.trimmingCharacters(in: .whitespaces)
        screenShare.turnServer = url.isEmpty ? nil : (url: url, username: settings.turnUsername, password: settings.turnPassword)
    }

    func applyAudioSettings() {
        audio.transmitMode = settings.transmitMode
        audio.vadThresholdDb = settings.vadThresholdDb
        audio.bitrate = Int32(VoiceBitrate.limited(settings.bitrate, maxBandwidth: session.serverInfo.maxBandwidth, frameMilliseconds: settings.frameMilliseconds))
        audio.frameMilliseconds = settings.frameMilliseconds
        // Reassigning the route would also drop a headset chosen for this call.
        if audio.route != settings.audioRoute { audio.route = settings.audioRoute }
        audio.mixWithOthers = settings.mixWithOthers
        audio.noiseSuppression = settings.noiseSuppression
        audio.autoSensitivity = settings.autoSensitivity
        audio.useVoiceProcessing = settings.voiceProcessing
        applyRememberedSelfState()
    }

    var isMuted: Bool { settings.rememberedSelfMute || settings.rememberedSelfDeaf }
    var isDeafened: Bool { settings.rememberedSelfDeaf }

    /// iPhone and Speaker also become the default for calls without a
    /// headset; a headset is chosen for this call only, as in the Phone app.
    func selectOutput(_ output: AudioOutput.Kind) {
        switch output {
        case .phone:
            settings.audioRoute = .earpiece
            audio.route = .earpiece
        case .speaker:
            settings.audioRoute = .speaker
            audio.route = .speaker
        case .device(let uid):
            audio.useDevice(uid)
        }
    }

    func toggleMute() {
        applyMute(.toggle)
    }

    private func applyMute(_ action: MuteAction) {
        let next = action.applying(muted: isMuted, deafened: isDeafened)
        guard next.muted != isMuted else { return }
        settings.rememberedSelfMute = next.muted
        settings.rememberedSelfDeaf = next.deafened
        applyRememberedSelfState()
        client.setSelfMute(next.muted)
        Haptics.impact(.medium)
    }

    func toggleDeafen() {
        let next = !isDeafened
        settings.rememberedSelfDeaf = next
        if next { settings.rememberedSelfMute = true }
        client.setSelfDeaf(next)
        applyRememberedSelfState()
        Haptics.impact(.medium)
    }

    private func applyRememberedSelfState() {
        audio.isMuted = isMuted
        audio.isDeafened = isDeafened
    }

    private func applyTalk(_ action: MuteAction) {
        if settings.transmitMode == .pushToTalk {
            let pressed = action.applying(pressed: audio.isPushToTalkPressed)
            guard pressed != audio.isPushToTalkPressed else { return }
            audio.isPushToTalkPressed = pressed
            if settings.hapticsOnTransmit { Haptics.impact(.rigid) }
        } else {
            applyMute(action)
        }
    }

    func setWhisperTarget(_ target: WhisperTarget?) {
        guard target != whisperTarget else { return }
        if target != nil {
            whisperID = whisperID.nextWhisper
        } else {
            setWhisperHeld(false)
            isWhisperMode = false
        }
        whisperTarget = target
        syncTransmitTarget { [client, whisperID] in
            if let target { target.register(whisperID, with: client) }
            else { client.clearVoiceTarget() }
        }
    }

    func beginHoldToTalk() {
        isHoldingToTalk = true
        audio.isPushToTalkPressed = true
        if settings.hapticsOnTransmit { Haptics.impact(.rigid) }
    }

    func endHoldToTalk() {
        guard isHoldingToTalk else { return }
        isHoldingToTalk = false
        audio.isPushToTalkPressed = false
        if settings.hapticsOnTransmit { Haptics.impact(.soft) }
    }

    /// Push to talk can be left on with a tap. The next call starts with the microphone closed.
    private func stopTalking() {
        releaseHeldControls()
        audio.isPushToTalkPressed = false
    }

    func releaseHeldControls() {
        endHoldToTalk()
        if isWhisperHeld { setWhisperHeld(false) }
    }

    func setWhisperHeld(_ held: Bool) {
        if held {
            guard whisperTarget != nil, !isMuted else { return }
        } else {
            guard isWhisperHeld else { return }
        }
        isWhisperHeld = held
        // Aim before opening the microphone, and close it before aiming elsewhere.
        if held { syncTransmitTarget() }
        if settings.transmitMode == .pushToTalk {
            audio.isPushToTalkPressed = held
        }
        if !held { syncTransmitTarget() }
    }

    private func syncTransmitTarget(register: (() -> Void)? = nil) {
        let whisper = whisperTarget != nil && (isWhisperMode || isWhisperHeld)
        audio.setTransmitTarget(whisper ? whisperID : .normal, register: register)
    }

    var isWhisperingNow: Bool { audio.transmitTarget != .normal }

    private func startPresence() {
        remote.activate()
        liveActivity.start(state: presenceState())
        presenceTimer?.invalidate()
        presenceTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refreshPresence() }
        }
        refreshPresence()
    }

    private func stopPresence() {
        presenceTimer?.invalidate()
        presenceTimer = nil
        liveActivity.end()
        remote.deactivate()
    }

    private func presenceState() -> VoiceActivityAttributes.ContentState {
        VoiceActivityAttributes.ContentState(
            server: activeServer,
            session: session,
            isMuted: isMuted,
            isDeafened: isDeafened,
            isTransmitting: audio.isTransmitting && !isMuted,
            isPushToTalk: settings.transmitMode == .pushToTalk,
            isWhispering: isWhisperingNow,
            theme: settings.theme.rawValue
        )
    }

    @discardableResult
    func refreshPresence(immediate: Bool = false) -> Task<Void, Never>? {
        guard session.state.isActive else { return nil }
        let state = presenceState()
        let published = liveActivity.update(state, immediate: immediate)
        remote.setNowPlaying(
            server: VoiceActivityAttributes().displayName(for: state),
            channel: state.channelName,
            muted: state.isMuted,
            isPlaying: settings.headsetButtonAction == .toggleTalk && settings.transmitMode == .pushToTalk
                ? audio.isPushToTalkPressed : !state.isMuted,
            speakers: state.speakers
        )
        return published
    }

    func setLocalMute(_ user: User, muted: Bool) {
        client.setLocalMute(session: user.session, muted: muted)
    }

    func setLocalVolume(_ user: User, volume: Float) {
        client.setLocalVolume(session: user.session, volume: volume)
    }

    func join(_ channel: Channel) {
        client.join(channel: channel.id)
        Haptics.selection()
    }

    func toggleCollapsed(_ channelID: UInt32) {
        guard let id = activeServer?.id else { return }
        var set = collapsedChannels[id] ?? []
        if set.contains(channelID) { set.remove(channelID) } else { set.insert(channelID) }
        collapsedChannels[id] = set
    }

    func isCollapsed(_ channelID: UInt32) -> Bool {
        guard let id = activeServer?.id else { return false }
        return collapsedChannels[id]?.contains(channelID) ?? false
    }

    func reloadIdentities() {
        identities = IdentityStore.shared.identities
        unavailableIdentityIDs = Self.unavailableIdentities(in: identities)
    }

    nonisolated private static func unavailableIdentities(in identities: [ClientIdentity]) -> Set<UUID> {
        Set(identities.filter { !IdentityStore.shared.hasKeychainItem(for: $0) }.map(\.id))
    }

    func noticesDidChange(scenePhase: ScenePhase) {
        let total = session.totalNoticesPosted
        let unseenCount = min(max(total - handledNoticeTotal, 0), session.notices.count)
        handledNoticeTotal = total
        guard unseenCount > 0 else { return }
        for notice in session.notices.suffix(unseenCount) {
            switch notice {
            case .textMessage(let id):
                if scenePhase != .active, settings.notifyOnMessage,
                   let message = session.messages.last(where: { $0.id == id }) {
                    postNotification(title: message.senderName, body: HTMLText.plainText(message.html))
                }
            case .userJoined, .userLeft, .userMoved:
                if settings.showPresenceNotices { showToast(notice) }
            case .permissionDenied, .info:
                showToast(notice)
            case .disconnected:
                if !session.wasConnectedThisSession { showToast(notice) }
            case .connected:
                break
            }
        }
    }

    private func showToast(_ notice: SessionNotice) {
        toast = notice
        toastTask?.cancel()
        toastTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled { toast = nil }
        }
    }

    func applyKeepScreenAwake() {
        UIApplication.shared.isIdleTimerDisabled = settings.keepScreenAwake && session.isConnected
    }

    private func requestNotificationPermission() {
        guard settings.notifyOnMessage else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    private func postNotification(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
