import Foundation
import MediaPlayer

@MainActor
final class RemoteCommands {
    var onCommand: (@MainActor (MuteAction) -> Void)?
    private var targets: [(MPRemoteCommand, Any)] = []

    static func bindings(_ center: MPRemoteCommandCenter) -> [(MPRemoteCommand, MuteAction)] {
        [(center.togglePlayPauseCommand, .toggle), (center.playCommand, .unmute), (center.pauseCommand, .mute)]
    }

    func activate() {
        guard targets.isEmpty else { return }
        let center = MPRemoteCommandCenter.shared()
        for (command, action) in Self.bindings(center) {
            command.isEnabled = true
            let target = command.addTarget { [weak self] _ in
                Task { @MainActor in self?.onCommand?(action) }
                return .success
            }
            targets.append((command, target))
        }
        for command in [center.nextTrackCommand, center.previousTrackCommand, center.skipForwardCommand, center.skipBackwardCommand] {
            command.isEnabled = false
        }
    }

    func deactivate() {
        for (command, target) in targets { command.removeTarget(target) }
        targets = []
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    func setNowPlaying(server: String, channel: String, muted: Bool, isPlaying: Bool, speakers: [String]) {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: channel.isEmpty ? server : "# \(channel)",
            MPMediaItemPropertyArtist: speakers.isEmpty ? server : "\(server) · \(speakers.joined(separator: ", "))",
            MPNowPlayingInfoPropertyIsLiveStream: true,
            // A headset sends Play while this is 0 and Pause while it is 1.
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
        ]
        info[MPMediaItemPropertyAlbumTitle] = muted ? "Muted" : "Live"
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
}
