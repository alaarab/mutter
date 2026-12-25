import Foundation

/// The server drops texts, mute changes and channel changes without a word when they come faster than
/// this. Like the server, it starts to count the time again when it gives something back.
struct ServerPace {
    static let burst = 5
    /// The server gives one back for each whole second. What comes a little early gets none.
    static let interval: TimeInterval = 1.1

    private var stored = burst
    private var since: TimeInterval

    init(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        since = now
    }

    private func regained(by now: TimeInterval) -> Int { Int((now - since) / Self.interval) }

    func left(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Int {
        min(Self.burst, stored + regained(by: now))
    }

    /// Takes one, unless that leaves fewer than `keeping`.
    @discardableResult
    mutating func spend(keeping: Int = 0, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        let available = left(now: now)
        guard available > keeping else { return false }
        if available == Self.burst || regained(by: now) > 0 { since = now }
        stored = available - 1
        return true
    }
}
