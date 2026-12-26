import SwiftUI
import ReplayKit
import WebRTC

final class FittedVideoView: UIView, RTCVideoViewDelegate {
    let videoView = RTCMTLVideoView(frame: .zero)
    private(set) var videoSize: CGSize = .zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        clipsToBounds = true
        videoView.videoContentMode = .scaleAspectFit
        videoView.backgroundColor = .black
        videoView.delegate = self
        addSubview(videoView)
    }

    required init?(coder: NSCoder) { nil }

    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.noIntrinsicMetric, height: UIView.noIntrinsicMetric)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        videoView.frame = Self.fittedFrame(for: videoSize, in: bounds)
        for renderingView in videoView.subviews {
            renderingView.contentMode = .scaleToFill
            renderingView.layer.contentsGravity = .resize
        }
    }

    func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        let update = { [weak self] in
            guard let self, size != self.videoSize else { return }
            self.videoSize = size
            self.setNeedsLayout()
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    static func fittedFrame(for content: CGSize, in container: CGRect) -> CGRect {
        guard content.width > 0, content.height > 0, container.width > 0, container.height > 0 else { return container }
        let scale = min(container.width / content.width, container.height / content.height)
        let width = (content.width * scale).rounded()
        let height = (content.height * scale).rounded()
        return CGRect(
            x: container.minX + ((container.width - width) / 2).rounded(),
            y: container.minY + ((container.height - height) / 2).rounded(),
            width: width,
            height: height
        )
    }
}

struct RTCVideoSurface: UIViewRepresentable {
    var track: RTCVideoTrack?

    func makeUIView(context: Context) -> FittedVideoView {
        FittedVideoView(frame: .zero)
    }

    func updateUIView(_ view: FittedVideoView, context: Context) {
        if context.coordinator.track !== track {
            context.coordinator.track?.remove(view.videoView)
            track?.add(view.videoView)
            context.coordinator.track = track
        }
    }

    static func dismantleUIView(_ view: FittedVideoView, coordinator: Coordinator) { coordinator.track?.remove(view.videoView) }
    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var track: RTCVideoTrack? }
}

final class NativeResolutionVideoView: UIView, RTCVideoViewDelegate {
    let videoView = RTCMTLVideoView(frame: .zero)
    var onVideoSizeChange: ((CGSize) -> Void)?
    private var videoSize: CGSize = .zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        clipsToBounds = true
        videoView.videoContentMode = .scaleAspectFit
        videoView.backgroundColor = .black
        videoView.delegate = self
        videoView.isAccessibilityElement = true
        videoView.accessibilityLabel = "Shared screen"
        videoView.accessibilityHint = "Pinch to zoom, double-tap to zoom in or back to fit"
        videoView.accessibilityTraits = [.allowsDirectInteraction]
        videoView.accessibilityIdentifier = "share-video"
        addSubview(videoView)
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        let screenScale = max(1, traitCollection.displayScale)
        let nativeSize = videoSize.width > 0 && videoSize.height > 0
            ? CGSize(width: videoSize.width / screenScale, height: videoSize.height / screenScale)
            : bounds.size
        let fitted = FittedVideoView.fittedFrame(for: nativeSize, in: bounds)
        let scale = nativeSize.width > 0 ? fitted.width / nativeSize.width : 1
        videoView.transform = .identity
        videoView.bounds = CGRect(origin: .zero, size: nativeSize)
        videoView.center = CGPoint(x: fitted.midX, y: fitted.midY)
        videoView.transform = CGAffineTransform(scaleX: scale, y: scale)
        for renderingView in videoView.subviews {
            renderingView.contentMode = .scaleToFill
            renderingView.layer.contentsGravity = .resize
        }
    }

    func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        let update = { [weak self] in
            guard let self, size != self.videoSize else { return }
            self.videoSize = size
            self.setNeedsLayout()
            self.onVideoSizeChange?(size)
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }
}

struct ZoomableVideoSurface: UIViewRepresentable {
    var track: RTCVideoTrack?
    var resetRequest: Int
    var onZoomChange: (Bool) -> Void
    var onSingleTap: () -> Void

    func makeUIView(context: Context) -> ZoomingScrollView {
        let content = NativeResolutionVideoView(frame: .zero)
        let scrollView = ZoomingScrollView(content: content)
        content.onVideoSizeChange = { [weak scrollView] size in
            scrollView?.setContentAspectSize(size)
        }
        scrollView.accessibilityIdentifier = "share-zoom"
        context.coordinator.content = content
        let reportFitOnCreation = onZoomChange
        DispatchQueue.main.async { reportFitOnCreation(false) }
        return scrollView
    }

    func updateUIView(_ scrollView: ZoomingScrollView, context: Context) {
        let coordinator = context.coordinator
        coordinator.onZoomChange = onZoomChange
        scrollView.onZoomChange = { [weak coordinator] zoom in
            coordinator?.report(zoomedIn: zoom > ZoomingScrollView.zoomedThreshold)
        }
        scrollView.onSingleTap = onSingleTap
        if coordinator.track !== track, let videoView = coordinator.content?.videoView {
            coordinator.track?.remove(videoView)
            track?.add(videoView)
            coordinator.track = track
            scrollView.resetZoom(animated: false)
        }
        if coordinator.handledResetRequest != resetRequest {
            coordinator.handledResetRequest = resetRequest
            scrollView.resetZoom(animated: true)
        }
    }

    static func dismantleUIView(_ scrollView: ZoomingScrollView, coordinator: Coordinator) {
        if let videoView = coordinator.content?.videoView { coordinator.track?.remove(videoView) }
    }

    func makeCoordinator() -> Coordinator { Coordinator(handledResetRequest: resetRequest) }

    final class Coordinator {
        var track: RTCVideoTrack?
        weak var content: NativeResolutionVideoView?
        var handledResetRequest: Int
        var onZoomChange: ((Bool) -> Void)?

        init(handledResetRequest: Int) {
            self.handledResetRequest = handledResetRequest
        }

        func report(zoomedIn: Bool) {
            onZoomChange?(zoomedIn)
        }
    }
}

struct ShareBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let shares = model.screenShare.availableShares
        if !shares.isEmpty, !model.screenShare.isWatching {
            Button { model.screenShare.watchAll() } label: {
                HStack(spacing: 10) {
                    Image(systemName: shares.count > 1 ? "rectangle.stack.fill" : shares[0].symbol)
                        .font(.icon(17, .semibold))
                        .foregroundStyle(Theme.speaking)
                        .frame(width: 28)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(Self.headline(names: shares.map { model.screenShare.displayName(for: $0) }))
                            .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(1)
                        Text(Self.detail(for: shares))
                            .font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    Text(shares.count > 1 && shares.count <= ScreenShareModel.maximumWatches ? "Watch all" : "Watch")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                    Image(systemName: "chevron.right").font(.icon(12, .semibold)).foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .frame(minHeight: 52)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("watch-shares")
            .accessibilityHint(shares.count > 1 ? "Opens all \(shares.count) \(Self.plural(for: shares))" : "Opens the shared \(shares[0].noun)")
            .background(Theme.speaking.opacity(0.12))
            .overlay(alignment: .bottom) { Divider().overlay(Theme.separator) }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("share-banner")
        }
    }

    static func headline(names: [String]) -> String {
        switch names.count {
        case 0: return "Someone is sharing"
        case 1: return "\(names[0]) is sharing"
        case 2: return "\(names[0]) and \(names[1]) are sharing"
        default: return "\(names[0]) and \(names.count - 1) others are sharing"
        }
    }

    static func detail(for shares: [ActiveShare]) -> String {
        guard shares.count == 1, let share = shares.first else { return "\(shares.count) \(plural(for: shares)) · tap a preview to switch" }
        return share.width > 0 ? "\(share.title) · \(share.width)×\(share.height)" : share.title
    }

    private static func plural(for shares: [ActiveShare]) -> String {
        shares.contains { $0.isCamera } ? "videos" : "screens"
    }
}

struct ScreenShareViewer: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var isZoomedIn = false
    @State private var resetRequest = 0
    @State private var isChromeHidden = false
    @State private var showsDiagnostics = false

    private var thumbnailSize: CGSize {
        if verticalSizeClass == .compact { return CGSize(width: 104, height: 64) }
        if horizontalSizeClass == .regular { return CGSize(width: 200, height: 120) }
        return CGSize(width: 136, height: 84)
    }

    var body: some View {
        let screenShare = model.screenShare
        let spotlight = screenShare.spotlight
        ZStack {
            Color.black.ignoresSafeArea()
            ZoomableVideoSurface(
                track: spotlight?.videoTrack,
                resetRequest: resetRequest,
                onZoomChange: { zoomed in isZoomedIn = zoomed },
                onSingleTap: { withAnimation(ThemeMotion.animation(DesignMotion.standard)) { isChromeHidden.toggle() } }
            )
            .ignoresSafeArea()
            if let spotlight, spotlight.videoTrack == nil || !spotlight.isLive {
                ShareConnectingState(watch: spotlight, overVideo: spotlight.videoTrack != nil)
                    .allowsHitTesting(spotlight.error != nil)
            }
            VStack(spacing: 0) {
                topBar(spotlight: spotlight)
                    .opacity(isChromeHidden ? 0 : 1)
                    .allowsHitTesting(!isChromeHidden)
                if model.screenSharer.sharing != nil {
                    OwnShareChip().padding(.top, isChromeHidden ? 12 : 8)
                }
                Spacer(minLength: 0)
                bottomArea
                    .opacity(isChromeHidden ? 0 : 1)
                    .allowsHitTesting(!isChromeHidden)
            }
        }
        .statusBarHidden()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("share-viewer")
        .onChange(of: screenShare.isWatching) { _, watching in if !watching { dismiss() } }
        .onChange(of: screenShare.spotlightID) { _, _ in
            isZoomedIn = false
            isChromeHidden = false
        }
    }

    private func topBar(spotlight: ShareWatch?) -> some View {
        let watchCount = model.screenShare.watches.count
        return HStack(spacing: 12) {
            Button {
                model.screenShare.stopWatching()
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.icon(15, .bold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(.black.opacity(0.7), in: Circle())
                    .overlay(Circle().strokeBorder(.white.opacity(0.18)))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(watchCount > 1 ? "Stop watching all screens" : "Stop watching")
            .accessibilityIdentifier("share-close")
            if let spotlight {
                VStack(alignment: .leading, spacing: 1) {
                    Text(model.screenShare.displayName(for: spotlight.share))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text(spotlight.share.title)
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.85))
                        .lineLimit(1)
                }
                .layoutPriority(1)
                Spacer(minLength: 8)
                Button { showsDiagnostics.toggle() } label: {
                    ShareLiveStatus(watch: spotlight, showsDiagnostics: showsDiagnostics)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .background(.black.opacity(0.7), in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityHint(showsDiagnostics ? "Hides stream details" : "Shows stream details")
            } else {
                Spacer()
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }

    private var bottomArea: some View {
        let screenShare = model.screenShare
        let others = screenShare.watches.filter { $0.id != screenShare.spotlight?.id }
        let unwatched = screenShare.unwatchedShares
        let size = thumbnailSize
        return VStack(alignment: .leading, spacing: 10) {
            if let notice = screenShare.notice {
                Text(notice)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.black.opacity(0.7), in: Capsule())
                    .frame(maxWidth: .infinity)
                    .transition(.opacity)
            }
            HStack(alignment: .bottom, spacing: 12) {
                if !others.isEmpty || !unwatched.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: horizontalSizeClass == .regular ? 12 : 10) {
                            ForEach(others, id: \.id) { watch in
                                ShareThumbnail(watch: watch, size: size)
                            }
                            ForEach(unwatched) { share in
                                UnwatchedShareThumbnail(share: share, size: size)
                            }
                        }
                        .padding(.horizontal, 2)
                    }
                    .scrollClipDisabled()
                }
                Spacer(minLength: 0)
                if isZoomedIn {
                    Button {
                        resetRequest += 1
                        isZoomedIn = false
                    } label: {
                        Label("Reset zoom", systemImage: "arrow.down.right.and.arrow.up.left")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .frame(minWidth: 44, minHeight: 44)
                            .background(.black.opacity(0.7), in: Capsule())
                            .overlay(Capsule().strokeBorder(.white.opacity(0.18)))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .fixedSize()
                    .accessibilityIdentifier("share-fit")
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 12)
        .animation(ThemeMotion.animation(DesignMotion.standard), value: isZoomedIn)
        .animation(ThemeMotion.animation(DesignMotion.standard), value: screenShare.notice)
    }
}

private struct ShareConnectingState: View {
    @Environment(AppModel.self) private var model
    let watch: ShareWatch
    var overVideo = false

    var body: some View {
        VStack(spacing: 12) {
            if watch.error == nil { ProgressView().tint(.white) }
            Text(watch.error ?? watch.connectionState)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.white)
                .multilineTextAlignment(.center)
            if watch.error != nil {
                Button("Retry") { model.screenShare.watch(watch.share) }
                    .buttonStyle(.borderedProminent)
                    .disabled(!model.screenShare.canWatch(watch.share))
            }
        }
        .padding(.horizontal, overVideo ? 20 : 32)
        .padding(.vertical, overVideo ? 14 : 0)
        .background {
            if overVideo {
                RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous).fill(.black.opacity(0.7))
            }
        }
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct ShareLiveStatus: View {
    let watch: ShareWatch
    var showsDiagnostics = false

    private var compactLabel: String {
        guard watch.isLive else { return watch.connectionState }
        let height = watch.stats.height
        return height > 0 ? "Live · \(height)p" : "Live"
    }

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(watch.isLive ? Theme.speaking : Theme.warning).frame(width: 8, height: 8)
            if showsDiagnostics && watch.isLive && !watch.stats.summary.isEmpty {
                Text(watch.stats.summary)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.white)
                    .monospacedDigit()
                    .lineLimit(1)
            } else {
                ViewThatFits(in: .horizontal) {
                    Text(compactLabel)
                    Text(watch.isLive ? "Live" : watch.connectionState)
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ShareThumbnail: View {
    @Environment(AppModel.self) private var model
    let watch: ShareWatch
    let size: CGSize

    var body: some View {
        let name = model.screenShare.displayName(for: watch.share)
        Button { model.screenShare.focus(watch.id) } label: {
            ZStack(alignment: .bottomLeading) {
                Color.black
                if watch.videoTrack != nil {
                    RTCVideoSurface(track: watch.videoTrack).allowsHitTesting(false)
                } else {
                    ProgressView().tint(.white).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .center, endPoint: .bottom)
                HStack(spacing: 5) {
                    Circle().fill(watch.isLive ? Theme.speaking : Theme.warning).frame(width: 6, height: 6)
                    Text(name).font(size.width > 150 ? .caption.weight(.semibold) : .caption2.weight(.semibold)).foregroundStyle(.white).lineLimit(1)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 3)
                .background(.black.opacity(0.6), in: Capsule())
                .padding(.horizontal, 6)
                .padding(.bottom, 6)
            }
            .frame(width: size.width, height: size.height)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous).strokeBorder(.white.opacity(0.22)))
            .contentShape(RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous))
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button { model.screenShare.focus(watch.id) } label: { Label("Show large", systemImage: "arrow.up.left.and.arrow.down.right") }
            Button(role: .destructive) { model.screenShare.stopWatching(watch.id) } label: { Label("Stop watching \(name)'s \(watch.share.noun)", systemImage: "eye.slash") }
        }
        .accessibilityLabel("\(name)'s \(watch.share.noun)")
        .accessibilityValue(watch.isLive ? "Live" : watch.connectionState)
        .accessibilityHint("Shows this \(watch.share.noun) large")
        .accessibilityAction(named: "Stop watching \(name)'s \(watch.share.noun)") { model.screenShare.stopWatching(watch.id) }
        .accessibilityIdentifier("share-thumbnail-\(name)")
    }
}

private struct UnwatchedShareThumbnail: View {
    @Environment(AppModel.self) private var model
    let share: ActiveShare
    let size: CGSize

    var body: some View {
        let name = model.screenShare.displayName(for: share)
        Button { model.screenShare.watch(share) } label: {
            VStack(spacing: 6) {
                Image(systemName: "plus.rectangle.on.rectangle").font(.icon(18, .semibold))
                Text("Watch \(name)").font(.caption2.weight(.semibold)).lineLimit(1)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .frame(width: size.width, height: size.height)
            .background(.black.opacity(0.7), in: RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous).strokeBorder(.white.opacity(0.3), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            .contentShape(RoundedRectangle(cornerRadius: Theme.radiusMedium, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Watch \(name)'s \(share.noun)")
        .accessibilityIdentifier("share-thumbnail-\(name)")
    }
}

private struct OwnShareChip: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button { model.screenSharer.stop() } label: {
            HStack(spacing: 8) {
                Circle().fill(Theme.danger).frame(width: 8, height: 8)
                Text("You're sharing").font(.caption.weight(.semibold)).foregroundStyle(.white)
                Text("Stop").font(.caption.weight(.bold)).foregroundStyle(Theme.danger)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .background(.black.opacity(0.7), in: Capsule())
            .overlay(Capsule().strokeBorder(.white.opacity(0.18)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("You're sharing your screen")
        .accessibilityHint("Stops sharing your screen")
        .accessibilityIdentifier("viewer-stop-screen-share")
    }
}

struct BroadcastPickerLauncher: UIViewRepresentable {
    var request: Int

    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        picker.preferredExtension = BroadcastChannel.extensionBundleIdentifier
        picker.showsMicrophoneButton = false
        picker.isUserInteractionEnabled = false
        picker.alpha = 0
        return picker
    }

    func updateUIView(_ picker: RPSystemBroadcastPickerView, context: Context) {
        guard request != context.coordinator.handledRequest else { return }
        context.coordinator.handledRequest = request
        for case let button as UIButton in picker.subviews {
            button.sendActions(for: .allTouchEvents)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(handledRequest: request) }

    final class Coordinator {
        var handledRequest: Int
        init(handledRequest: Int) { self.handledRequest = handledRequest }
    }
}

struct OwnShareBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let sharer = model.screenSharer
        if let share = sharer.sharing {
            HStack(spacing: 10) {
                Image(systemName: "rectangle.on.rectangle.angled.fill").foregroundStyle(Theme.speaking)
                VStack(alignment: .leading, spacing: 1) {
                    Text("You're sharing your screen")
                        .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink)
                    Text(Self.viewerLine(share.viewers))
                        .font(.caption).foregroundStyle(Theme.muted)
                }
                Spacer()
                Button { sharer.stop() } label: {
                    Text("Stop")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.danger)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop sharing my screen")
                .accessibilityIdentifier("stop-screen-share")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(Theme.speaking.opacity(0.12))
            .overlay(alignment: .bottom) { Divider().overlay(Theme.separator) }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("own-screen-share")
        } else if let problem = sharer.problem {
            Text(problem)
                .font(.caption)
                .foregroundStyle(Theme.danger)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
        }
    }

    static func viewerLine(_ viewers: Int) -> String {
        switch viewers {
        case 0: return "Nobody is watching yet"
        case 1: return "1 person watching"
        default: return "\(viewers) people watching"
        }
    }
}
