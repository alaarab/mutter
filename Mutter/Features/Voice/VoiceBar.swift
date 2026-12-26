import SwiftUI
import MumbleClient

struct VoiceBar: View {
    @Environment(AppModel.self) private var model
    @State private var showTargets = false
    @State private var showSettings = false
    @State private var broadcastPickerRequest = 0

    private var session: ServerSession { model.session }
    private var audio: AudioEngine { model.audio }
    private var activeOutput: AudioOutput {
        audio.outputs.first { $0.kind == audio.activeOutput } ?? (model.settings.audioRoute == .speaker ? .speaker : .phone)
    }

    var body: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Image(systemName: "number").font(.caption.weight(.bold)).foregroundStyle(Theme.accent)
                        Text(session.myChannel?.name ?? "—")
                            .font(.label)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    HStack(spacing: -6) {
                        ForEach(session.talkingUsers.prefix(5)) { user in
                            Avatar(name: user.name, texture: user.texture, size: 18)
                                .overlay(Circle().strokeBorder(Theme.surface, lineWidth: 1.5))
                        }
                        if session.talkingUsers.isEmpty {
                            Text(statusLine)
                                .font(.caption2)
                                .foregroundStyle(audio.isTransmitting ? Theme.speaking : Theme.muted)
                        } else {
                            Text(" \(session.talkingUsers.map { $0.name }.joined(separator: ", "))")
                                .font(.caption2)
                                .foregroundStyle(Theme.speaking)
                                .lineLimit(1)
                                .padding(.leading, 8)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(-1)

                RoundIconButton(
                    symbol: model.isMuted ? "mic.slash.fill" : "mic.fill",
                    label: model.isMuted ? "Unmute" : "Mute",
                    active: model.isMuted,
                    activeColor: Theme.danger,
                    size: 42
                ) { model.toggleMute() }
                .overlay(
                    Circle()
                        .strokeBorder(Theme.speaking, lineWidth: 2.5)
                        .opacity(audio.isTransmitting && !model.isMuted ? 1 : 0)
                        .animation(.easeOut(duration: 0.15), value: audio.isTransmitting)
                )

                RoundIconButton(
                    symbol: "headphones",
                    label: model.isDeafened ? "Undeafen" : "Deafen",
                    active: model.isDeafened,
                    activeColor: Theme.danger,
                    size: 42
                ) { model.toggleDeafen() }

                Menu {
                    Picker("Audio output", selection: Binding(
                        get: { audio.activeOutput },
                        set: { model.selectOutput($0) }
                    )) {
                        ForEach(audio.outputs) { output in Label(output.title, systemImage: output.symbol).tag(output.kind) }
                    }
                } label: {
                    Image(systemName: activeOutput.symbol)
                        .font(.icon(17, .semibold))
                        .frame(width: 42, height: 42)
                        .foregroundStyle(Theme.ink)
                        .background(Theme.surfaceElevated, in: Circle())
                }
                .accessibilityLabel("Audio output: \(activeOutput.title)")
                .accessibilityIdentifier("audio-output")

                Menu {
                    Picker("Transmit", selection: Binding(
                        get: { model.settings.transmitMode },
                        set: {
                            model.settings.transmitMode = $0
                            audio.transmitMode = $0
                        }
                    )) {
                        ForEach(TransmitMode.allCases) { mode in Label(mode.title, systemImage: mode.symbol).tag(mode) }
                    }
                    Button { showTargets = true } label: {
                        Label(model.whisperTarget == nil ? "Whisper or shout…" : "Whisper target: \(model.whisperTarget!.title)", systemImage: "person.wave.2")
                    }
                    if model.whisperTarget != nil && model.settings.transmitMode != .pushToTalk {
                        Toggle(isOn: Binding(get: { model.isWhisperMode }, set: { model.isWhisperMode = $0 })) {
                            Label("Whisper mode", systemImage: "waveform.badge.mic")
                        }
                    }
                    if model.screenSharer.sharing != nil {
                        Button { model.screenSharer.stop() } label: {
                            Label("Stop sharing screen", systemImage: "rectangle.on.rectangle.slash")
                        }
                    } else if model.screenSharer.isReady {
                        Button { broadcastPickerRequest += 1 } label: {
                            Label("Share screen", systemImage: "rectangle.on.rectangle.angled")
                        }
                    }
                    Button { showSettings = true } label: { Label("Settings", systemImage: "gearshape") }
                    Button(role: .destructive) { model.disconnect() } label: { Label("Disconnect", systemImage: "phone.down.fill") }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.icon(17, .semibold))
                        .frame(width: 42, height: 42)
                        .foregroundStyle(Theme.ink)
                        .background(Theme.surfaceElevated, in: Circle())
                }
            }

            if model.settings.transmitMode == .pushToTalk {
                HStack(spacing: 8) {
                    PushToTalkButton()
                    if model.whisperTarget != nil { WhisperHoldButton() }
                }
            } else {
                if model.settings.transmitMode == .voiceActivity {
                    LevelMeter(level: audio.inputLevelDb, threshold: model.settings.autoSensitivity ? audio.effectiveThresholdDb : model.settings.vadThresholdDb, active: audio.isTransmitting)
                        .padding(.horizontal, 2)
                }
                if model.whisperTarget != nil && !model.isWhisperMode { WhisperHoldButton() }
            }
            if model.isWhisperingNow, let target = model.whisperTarget {
                Label("Whispering to \(target.title)", systemImage: "person.wave.2.fill")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.whisper)
            }
            if let error = audio.lastError {
                Text(error).font(.caption2).foregroundStyle(Theme.danger)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(BroadcastPickerLauncher(request: broadcastPickerRequest).frame(width: 1, height: 1).accessibilityHidden(true))
        .sheet(isPresented: $showTargets) { VoiceTargetsSheet() }
        .sheet(isPresented: $showSettings) { SettingsView() }
    }

    private var statusLine: String {
        if session.isConnected && session.mediaState != .ready { return "Voice paused" }
        if model.isDeafened { return "Deafened" }
        if model.isMuted { return "Muted" }
        if audio.isTransmitting { return "Transmitting" }
        switch model.settings.transmitMode {
        case .pushToTalk: return "Hold the button to talk"
        case .voiceActivity: return "Listening for your voice"
        case .continuous: return "Always transmitting"
        }
    }
}

struct WhisperHoldButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "person.wave.2.fill").font(.icon(15, .semibold))
            Text(model.isWhisperHeld ? "Whispering" : "Whisper").font(.ui(14, .semibold, relativeTo: .subheadline))
        }
        .foregroundStyle(model.isWhisperHeld ? Theme.onStatus : Theme.whisper)
        .padding(.horizontal, 14)
        .frame(height: 48)
        .background(model.isWhisperHeld ? Theme.whisper : Theme.whisper.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onHold(
            onPress: {
                model.setWhisperHeld(true)
                if model.settings.hapticsOnTransmit { Haptics.impact(.rigid) }
            },
            onRelease: { model.setWhisperHeld(false) }
        )
        .accessibilityLabel("Hold to whisper")
    }
}

struct PushToTalkButton: View {
    @Environment(AppModel.self) private var model

    private var isOn: Bool { model.audio.isPushToTalkPressed }

    var body: some View {
        let toggle = model.settings.pushToTalkStyle == .toggle
        Group {
            if toggle {
                Button {
                    model.audio.isPushToTalkPressed.toggle()
                    if model.settings.hapticsOnTransmit { Haptics.impact(.rigid) }
                } label: { label }
                .buttonStyle(.plain)
            } else {
                label
                    .onHold(
                        onPress: { model.beginHoldToTalk() },
                        onRelease: { model.endHoldToTalk() }
                    )
            }
        }
        .accessibilityLabel(toggle ? "Toggle talking" : "Hold to talk")
    }

    private var label: some View {
        HStack(spacing: 8) {
            Image(systemName: isOn ? "waveform" : "hand.tap.fill")
                .font(.icon(16, .semibold))
            Text(isOn ? "Talking" : (model.settings.pushToTalkStyle == .toggle ? "Tap to talk" : "Hold to talk"))
                .font(.ui(14, .semibold, relativeTo: .subheadline))
        }
        .foregroundStyle(isOn ? Theme.onStatus : Theme.ink)
        .frame(maxWidth: .infinity)
        .frame(height: 48)
        .background(isOn ? Theme.speaking : Theme.surfaceElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .animation(.easeOut(duration: 0.1), value: isOn)
    }
}
