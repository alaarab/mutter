import Observation

@Observable
final class AudioResources {
    private enum State { case stopped, waitingForSession, running, needsGraph }
    private var state = State.stopped

    var isRunning: Bool { state == .running }
    var hasSession: Bool { isRunning || state == .needsGraph }

    @ObservationIgnored private var deactivateSession: (() throws -> Void)?
    @ObservationIgnored var stopInput: (() -> Void)?
    @ObservationIgnored var detachSource: (() -> Void)?

    enum Request { case connect, foreground, interruptionEnded(shouldResume: Bool), routeChanged }
    enum Action { case none, start, checkPlayback, rebuild }

    func action(for request: Request) -> Action {
        switch request {
        case .connect:
            if isRunning { return .none }
        case .foreground:
            if state == .stopped { return .none }
            if isRunning { return .checkPlayback }
        case .interruptionEnded(let shouldResume):
            return shouldResume && state == .waitingForSession ? .start : .none
        case .routeChanged:
            return hasSession ? .rebuild : .none
        }
        // An interruption may never send an end notification.
        return state == .needsGraph ? .rebuild : .start
    }

    func start(activate: () throws -> Void, deactivate: @escaping () throws -> Void,
               run: () throws -> Void) throws {
        state = .waitingForSession
        try activate()
        deactivateSession = deactivate
        do {
            try run()
            state = .running
        } catch {
            releaseSession()
            throw error
        }
    }

    func rebuild(_ run: () throws -> Void) throws {
        stopGraph()
        do {
            try run()
            state = .running
        } catch {
            // In the background we may not be able to reacquire the session.
            state = .needsGraph
            stopGraph()
            throw error
        }
    }

    private func stopGraph() {
        stopInput?()
        stopInput = nil
        detachSource?()
        detachSource = nil
    }

    func interrupt() {
        guard state != .stopped else { return }
        state = .waitingForSession
        releaseSession()
    }

    func stop() {
        state = .stopped
        releaseSession()
    }

    private func releaseSession() {
        stopGraph()
        do {
            try deactivateSession?()
            deactivateSession = nil
        } catch {
            // A subsequent stop can retry deactivation.
        }
    }
}
