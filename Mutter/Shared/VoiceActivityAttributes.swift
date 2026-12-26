import Foundation

struct VoiceActivityAttributes: Codable {
    struct ContentState: Codable, Hashable {
        var serverName: String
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
    }
}

#if os(iOS)
import ActivityKit

extension VoiceActivityAttributes: ActivityAttributes {}
#endif
