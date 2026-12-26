import Foundation
import MumbleClient

@main struct LiveActivityProbe {
    static func muteChecks() {
        for deafened in [false, true] {
            var state = (muted: deafened, deafened: deafened)
            for _ in 0..<2 {
                state = MuteAction.mute.applying(muted: state.muted, deafened: state.deafened)
                precondition(state.muted && state.deafened == deafened, "Mute must never open the microphone or undo deafen")
            }
            for _ in 0..<2 {
                state = MuteAction.unmute.applying(muted: state.muted, deafened: state.deafened)
                precondition(!state.muted && !state.deafened, "Unmute must leave the microphone unmuted")
            }
            precondition(MuteAction.toggle.applying(muted: state.muted, deafened: state.deafened).muted)
        }
    }

    @MainActor static func switchServers() async throws {
        let client = MumbleClient()
        defer {
            client.disconnect()
            IntentBridge.shared.handler = nil
        }
        IntentBridge.shared.handler = { action in
            if case .microphone(.toggle) = action { client.setSelfMute(true) }
        }
        var previous: VoiceActivityAttributes.ContentState?
        var freshness = LiveActivityFreshness()
        let now = Date()
        for (name, port) in zip(["A", "B"], CommandLine.arguments.dropFirst()) {
            let server = SavedServer(name: name, host: "127.0.0.1", port: UInt16(port)!, username: "Listener")
            let before = client.session.connectionNumber
            client.connect(to: server.endpoint, options: ConnectionOptions(username: server.username))
            try await waitForConnection(client, after: before)
            let state = VoiceActivityAttributes.ContentState(
                server: server, session: client.session, isMuted: false, isDeafened: false,
                isTransmitting: false, isPushToTalk: true, isWhispering: false, theme: nil)
            precondition(state.serverName == name && client.session.endpoint == server.endpoint)
            precondition(freshness.shouldPublish(stateChanged: previous != state, at: now))
            freshness.recordPublish(at: now)
            previous = try JSONDecoder().decode(VoiceActivityAttributes.ContentState.self, from: JSONEncoder().encode(state))
        }
        precondition(previous?.serverName == "B" && previous?.channelName == "Root")
        await IntentBridge.shared.dispatch(.microphone(.toggle))
        for _ in 0..<200 {
            if client.session.me?.isSelfMuted == true { return }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        fatalError("Timed out waiting for the second server to acknowledge mute")
    }

    @MainActor static func main() async throws {
        let decoder = JSONDecoder()
        let attributes = try decoder.decode(VoiceActivityAttributes.self, from: Data(#"{"serverName":"Old"}"#.utf8))
        let content = """
        {"channelName":"Root","speakers":[],"isMuted":false,"isDeafened":false,
         "isTransmitting":false,"onlineCount":1,"isPushToTalk":true,"isWhispering":false}
        """
        var state = try decoder.decode(VoiceActivityAttributes.ContentState.self, from: Data(content.utf8))
        precondition(attributes.displayName(for: state) == "Old")
        state.serverName = "New"
        precondition(attributes.displayName(for: state) == "New")
        muteChecks()

        let start = Date(timeIntervalSince1970: 1_000_000)
        var freshness = LiveActivityFreshness()
        precondition(freshness.needsKeepAlive(at: start), "Nothing published yet means the first update must go out")
        freshness.recordPublish(at: start)

        let staleDate = freshness.staleDate(publishedAt: start)
        let staleAfter = staleDate.timeIntervalSince(start)
        precondition(staleAfter > LiveActivityFreshness.keepAliveInterval, "The stale date must sit beyond the keep-alive cadence")
        precondition(staleAfter <= LiveActivityFreshness.keepAliveInterval * 3, "A dead session must go stale within a few keep-alive periods")

        precondition(!freshness.shouldPublish(stateChanged: false, at: start.addingTimeInterval(30)), "An unchanged state is not republished before the keep-alive is due")
        precondition(freshness.shouldPublish(stateChanged: true, at: start.addingTimeInterval(1)), "A changed state is always published")
        precondition(freshness.shouldPublish(stateChanged: false, at: start.addingTimeInterval(LiveActivityFreshness.keepAliveInterval)), "An unchanged state is republished once the keep-alive is due")

        let keepAliveTime = start.addingTimeInterval(LiveActivityFreshness.keepAliveInterval)
        freshness.recordPublish(at: keepAliveTime)
        precondition(freshness.staleDate(publishedAt: keepAliveTime) > staleDate, "Each keep-alive pushes the stale date forward")
        precondition(keepAliveTime < staleDate, "A healthy session refreshes before it would go stale")

        freshness.reset()
        precondition(freshness.lastPublishedAt == nil)
        precondition(freshness.needsKeepAlive(at: keepAliveTime))
        if CommandLine.arguments.count == 3 { try await switchServers() }
        print("PASS live activity freshness")
    }
}
