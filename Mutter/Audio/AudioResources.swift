import Foundation
import Observation

final class AudioRebuildScheduler {
    private let schedule: (TimeInterval, DispatchWorkItem) -> Void
    private var pending: DispatchWorkItem?
    private var generation = 0
    private var failures = 0
    private var settling = false
    private var needsCheck = false

    init(schedule: @escaping (TimeInterval, DispatchWorkItem) -> Void = { delay, work in
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }) {
        self.schedule = schedule
    }

    func request(resetsBackoff: Bool = false, immediate: Bool = false, _ rebuild: @escaping () -> Void) {
        if settling {
            needsCheck = true
            return
        }
        if resetsBackoff && failures > 0 { cancel() }
        guard pending == nil else { return }
        if immediate { rebuild() }
        else { enqueue(after: 0.3, rebuild) }
    }

    func failed(_ retry: @escaping () -> Void) {
        guard pending == nil else { return }
        let delays = [0.3, 1, 3, 10]
        let delay = delays[failures]
        failures = min(failures + 1, delays.count - 1)
        enqueue(after: delay, retry)
    }

    func succeeded(_ checkPlayback: @escaping () -> Void) {
        cancel()
        settling = true
        enqueue(after: 0.4) { [weak self] in
            guard let self else { return }
            self.settling = false
            if self.needsCheck {
                self.needsCheck = false
                checkPlayback()
            }
        }
    }

    func cancel() {
        pending?.cancel()
        pending = nil
        generation += 1
        failures = 0
        settling = false
        needsCheck = false
    }

    private func enqueue(after delay: TimeInterval, _ action: @escaping () -> Void) {
        let work = DispatchWorkItem { [weak self, generation] in
            guard let self, self.generation == generation else { return }
            self.pending = nil
            action()
        }
        pending = work
        schedule(delay, work)
    }
}

@Observable
final class AudioResources {
    private enum State { case stopped, waitingForSession, running, needsGraph }
    private var state = State.stopped

    var isStopped: Bool { state == .stopped }
    var isRunning: Bool { state == .running }
    var hasSession: Bool { isRunning || state == .needsGraph }

    @ObservationIgnored var selectedDeviceUID: String? {
        didSet { if selectedDeviceUID != nil { prefersBuiltIn = false } }
    }
    @ObservationIgnored private var prefersBuiltIn = false

    func selectBuiltIn() {
        selectedDeviceUID = nil
        prefersBuiltIn = !isStopped
    }

    func chooseHeadset(_ first: @autoclosure () -> String?, connected: (String) -> Bool) {
        if let uid = selectedDeviceUID, connected(uid) { return }
        selectedDeviceUID = prefersBuiltIn ? nil : first()
    }

    @ObservationIgnored private var deactivateSession: (() throws -> Void)?
    @ObservationIgnored var stopInput: (() -> Void)?
    @ObservationIgnored var detachSource: (() -> Void)?
    @ObservationIgnored let rebuilds: AudioRebuildScheduler

    init(rebuilds: AudioRebuildScheduler = AudioRebuildScheduler()) {
        self.rebuilds = rebuilds
    }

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
               retryActivation: (() -> Void)? = nil, run: () throws -> Void) throws {
        state = .waitingForSession
        do {
            try activate()
        } catch {
            if let retryActivation { rebuilds.failed(retryActivation) }
            throw error
        }
        rebuilds.cancel()
        deactivateSession = deactivate
        do {
            try run()
            state = .running
        } catch {
            // Kept, so that a headset that isn't ready yet only needs another try.
            state = .needsGraph
            stopGraph()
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
        selectedDeviceUID = nil
        prefersBuiltIn = false
        releaseSession()
    }

    private func releaseSession() {
        rebuilds.cancel()
        stopGraph()
        do {
            try deactivateSession?()
            deactivateSession = nil
        } catch {
            // A subsequent stop can retry deactivation.
        }
    }
}
