import SwiftUI
import MumbleClient

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var presentedTrustPrompt: TrustPrompt?
    @State private var isTrustSheetOnScreen = false
    @State private var trustPresentationTask: Task<Void, Never>?

    private static let modalHandoffDelay: Duration = .milliseconds(600)

    private var hasStorageError: Bool {
        model.settings.storageError != nil || model.servers.storageError != nil
    }

    var body: some View {
        @Bindable var model = model
        Group {
            if model.activeServer != nil && (model.session.state.isActive || model.isShowingLostSession) && !model.isSessionMinimized {
                SessionView()
                    .safeAreaInset(edge: .top) {
                        if model.session.isConnected, model.session.mediaState != .ready {
                            if model.session.mediaState == .paused, let channel = model.session.myChannel {
                                let connection = model.session.connectionNumber
                                Button("Resume voice and sharing in \(channel.name)") {
                                    model.client.resumeMedia(in: channel, connection: connection)
                                }
                            } else {
                                Text("Media paused while returning to your channel")
                            }
                        }
                    }
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            } else {
                HomeView()
                    .transition(.opacity)
            }
        }
        .animation(reduceMotion ? nil : ThemeMotion.animation(DesignMotion.panel), value: model.session.state.isActive)
        .animation(reduceMotion ? nil : ThemeMotion.animation(DesignMotion.panel), value: model.isSessionMinimized)
        .animation(reduceMotion ? nil : ThemeMotion.animation(DesignMotion.theme), value: model.settings.theme)
        .transaction { if reduceMotion { $0.disablesAnimations = true } }
        .background(Theme.background.ignoresSafeArea())
        .alert("Couldn't save credentials", isPresented: Binding(
            get: { hasStorageError && presentedTrustPrompt == nil && !isTrustSheetOnScreen },
            set: { if !$0 { model.settings.storageError = nil; model.servers.storageError = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.settings.storageError ?? model.servers.storageError ?? "Please try again.")
        }
        .alert("Can’t connect", isPresented: Binding(isPresent: $model.connectionProblem)) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.connectionProblem ?? "")
        }
        .sheet(item: $presentedTrustPrompt, onDismiss: {
            isTrustSheetOnScreen = false
            presentPendingTrustPrompt()
        }) { prompt in
            CertificateTrustSheet(prompt: prompt)
                .interactiveDismissDisabled()
                .onAppear { isTrustSheetOnScreen = true }
        }
        .onChange(of: model.trustPrompt?.id, initial: true) { _, _ in
            presentPendingTrustPrompt()
        }
        .onChange(of: hasStorageError) { _, _ in
            presentPendingTrustPrompt()
        }
        .onChange(of: model.session.state) { _, state in
            model.sessionStateDidChange(state)
        }
        .onChange(of: model.session.mediaConnection) { _, connection in
            model.audio.mediaConnection = connection
            model.refreshPresence(immediate: true)
        }
        .onChange(of: scenePhase) { _, phase in
            DiagnosticsLog.shared.add("app", "scene → \(phase)")
            if phase != .active { model.releaseHeldControls() }
            switch phase {
            case .background: model.setBackgrounded(true)
            case .active: model.setBackgrounded(false)
            default: break
            }
        }
        .onChange(of: model.session.totalNoticesPosted) { _, _ in
            model.noticesDidChange(scenePhase: scenePhase)
        }
    }

    private func presentPendingTrustPrompt() {
        trustPresentationTask?.cancel()
        trustPresentationTask = nil
        guard let pendingPrompt = model.trustPrompt else {
            presentedTrustPrompt = nil
            return
        }
        if let shownPrompt = presentedTrustPrompt, shownPrompt.id != pendingPrompt.id {
            presentedTrustPrompt = nil
            if isTrustSheetOnScreen { return }
        }
        guard presentedTrustPrompt == nil, !hasStorageError, !isTrustSheetOnScreen else { return }
        trustPresentationTask = Task {
            try? await Task.sleep(for: Self.modalHandoffDelay)
            guard !Task.isCancelled, !hasStorageError, !isTrustSheetOnScreen, model.trustPrompt?.id == pendingPrompt.id else { return }
            presentedTrustPrompt = pendingPrompt
        }
    }
}
