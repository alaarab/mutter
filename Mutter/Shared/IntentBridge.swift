import Foundation

enum MuteAction: Sendable {
    case mute, unmute, toggle

    init(displayedMuted: Bool) {
        self = displayedMuted ? .unmute : .mute
    }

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

@MainActor
final class VoiceActivityUpdates {
    private var pending: Task<Void, Never>?

    func cancel() {
        pending?.cancel()
        pending = nil
    }

    func submit(needed: Bool, immediate: Bool, publish: @escaping @MainActor () async -> Void) -> Task<Void, Never>? {
        guard needed || (immediate && pending != nil) else { return nil }
        cancel()
        let task = Task {
            if !immediate { try? await Task.sleep(nanoseconds: 300_000_000) }
            guard !Task.isCancelled else { return }
            await publish()
            if !Task.isCancelled { self.pending = nil }
        }
        pending = task
        return task
    }
}
