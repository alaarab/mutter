import Foundation

enum MuteAction: Sendable {
    case mute, unmute, toggle

    func applying(muted: Bool, deafened: Bool) -> (muted: Bool, deafened: Bool) {
        switch self {
        case .mute: return (true, deafened)
        case .unmute: return (false, false)
        case .toggle: return (!(muted || deafened), false)
        }
    }

    func applying(pressed: Bool) -> Bool {
        switch self {
        case .mute: return false
        case .unmute: return true
        case .toggle: return !pressed
        }
    }
}

enum IntentAction: Sendable {
    case microphone(MuteAction)
    case toggleDeafen
    case toggleTalk
    case disconnect
}

@MainActor
final class IntentBridge {
    static let shared = IntentBridge()
    var handler: (@MainActor (IntentAction) async -> Void)?

    func dispatch(_ action: IntentAction) async {
        await handler?(action)
    }
}
