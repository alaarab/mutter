/// Each successful step owns its cleanup, even if the engine never starts.
final class AudioResources {
    private var deactivateSession: (() throws -> Void)?
    var stopInput: (() -> Void)?
    var detachSource: (() -> Void)?

    func start(activate: () throws -> Void, deactivate: @escaping () throws -> Void,
               run: () throws -> Void) throws {
        try activate()
        deactivateSession = deactivate
        do {
            try run()
        } catch {
            stop()
            throw error
        }
    }

    func stopGraph() {
        stopInput?()
        stopInput = nil
        detachSource?()
        detachSource = nil
    }

    func stop() {
        stopGraph()
        do {
            try deactivateSession?()
            deactivateSession = nil
        } catch {
            // A subsequent stop can retry deactivation.
        }
    }
}
