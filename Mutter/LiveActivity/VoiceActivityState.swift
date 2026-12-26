import MumbleClient

extension VoiceActivityAttributes.ContentState {
    @MainActor
    init(server: SavedServer?, session: ServerSession, isMuted: Bool, isDeafened: Bool, isTransmitting: Bool,
         isPushToTalk: Bool, isWhispering: Bool, theme: String?) {
        let voice = session.voicePresence(gateOpen: isTransmitting)
        self.init(
            serverName: server?.displayName ?? session.endpoint?.displayString ?? "Mutter",
            channelName: session.myChannel?.name ?? "",
            speakers: Array(session.talkingUsers.filter { $0.session != session.mySession }.map { $0.name }.prefix(4)),
            isMuted: isMuted,
            isDeafened: isDeafened,
            isTransmitting: voice.isTransmitting,
            onlineCount: session.users.count,
            isPushToTalk: isPushToTalk,
            isWhispering: isWhispering,
            theme: theme,
            isReconnecting: session.isConnected ? nil : true,
            isMediaPaused: voice.isMediaPaused ? true : nil
        )
    }
}
