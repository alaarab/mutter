import Foundation

struct VoiceActivityAttributes: Codable {
    // Older activities stored the name only in their immutable attributes.
    var serverName: String?

    func displayName(for state: ContentState) -> String {
        state.serverName ?? serverName ?? "Mutter"
    }

    struct ContentState: Codable, Hashable {
        var serverName: String?
        var channelName: String
        var speakers: [String]
        var isMuted: Bool
        var isDeafened: Bool
        var isTransmitting: Bool
        var onlineCount: Int
        var isPushToTalk: Bool
        var isWhispering: Bool
        var theme: String? = nil
        var isReconnecting: Bool? = nil
        var isMediaPaused: Bool? = nil
    }
}

#if os(iOS)
import ActivityKit

extension VoiceActivityAttributes: ActivityAttributes {}
#endif
