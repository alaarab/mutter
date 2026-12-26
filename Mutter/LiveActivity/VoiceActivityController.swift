import ActivityKit
import Foundation

@MainActor
final class VoiceActivityController {
    private var activity: Activity<VoiceActivityAttributes>?
    private var lastState: VoiceActivityAttributes.ContentState?
    private let updates = VoiceActivityUpdates()
    private var freshness = LiveActivityFreshness()

    nonisolated static func endAllOnLaunch() {
        let activitiesFromEarlierLaunches = Activity<VoiceActivityAttributes>.activities
        Task { @MainActor in await end(activitiesFromEarlierLaunches) }
    }

    private static func end(_ activities: [Activity<VoiceActivityAttributes>]) async {
        for activity in activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    func start(state: VoiceActivityAttributes.ContentState, now: Date = Date()) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        if activity != nil {
            update(state, now: now, immediate: true)
            return
        }
        let leftoverActivities = Activity<VoiceActivityAttributes>.activities
        do {
            activity = try Activity.request(
                attributes: VoiceActivityAttributes(),
                content: ActivityContent(state: state, staleDate: freshness.staleDate(publishedAt: now)),
                pushType: nil
            )
            lastState = state
            freshness.recordPublish(at: now)
        } catch {
            activity = nil
        }
        Task { await Self.end(leftoverActivities) }
    }

    /// Changes are held briefly so a burst of talking updates goes out as
    /// one; `immediate` skips that for something the person just pressed.
    /// The returned task finishes once the system has the new state.
    @discardableResult
    func update(_ state: VoiceActivityAttributes.ContentState, now: Date = Date(), immediate: Bool = false) -> Task<Void, Never>? {
        guard let activity else { return nil }
        let stateChanged = state != lastState
        let needed = freshness.shouldPublish(stateChanged: stateChanged, at: now)
        let staleDate = freshness.staleDate(publishedAt: now)
        let keepAlive = needed && !stateChanged
        let task = updates.submit(needed: needed, immediate: immediate || keepAlive) {
            await activity.update(ActivityContent(state: state, staleDate: staleDate))
        }
        guard let task else { return nil }
        lastState = state
        freshness.recordPublish(at: now)
        return task
    }

    func end() {
        updates.cancel()
        freshness.reset()
        guard let current = activity else { return }
        activity = nil
        lastState = nil
        Task {
            await current.end(nil, dismissalPolicy: .immediate)
        }
    }
}
