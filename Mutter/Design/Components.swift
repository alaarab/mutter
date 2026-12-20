import SwiftUI
import ImageIO
import Observation
import MumbleClient

@MainActor
@Observable
final class AvatarImageCache {
    static let shared = AvatarImageCache()

    nonisolated private static let thumbnailPixelSize = 256
    nonisolated private static let maximumSourceDimension = 4096
    nonisolated private static let maximumSourcePixels = 2048 * 2048

    private(set) var completedDecodes = 0

    @ObservationIgnored private let thumbnails: NSCache<NSData, UIImage> = {
        let cache = NSCache<NSData, UIImage>()
        cache.countLimit = 300
        return cache
    }()
    @ObservationIgnored private let unusableTextures: NSCache<NSData, NSNumber> = {
        let cache = NSCache<NSData, NSNumber>()
        cache.countLimit = 300
        return cache
    }()
    @ObservationIgnored private var decodesInFlight: Set<NSData> = []

    func thumbnail(for texture: Data) -> UIImage? {
        _ = completedDecodes
        let key = texture as NSData
        if let cached = thumbnails.object(forKey: key) { return cached }
        guard unusableTextures.object(forKey: key) == nil, !decodesInFlight.contains(key) else { return nil }
        decodesInFlight.insert(key)
        Task.detached(priority: .utility) {
            let decoded = Self.decodeThumbnail(from: texture)
            await self.finishDecode(key, image: decoded)
        }
        return nil
    }

    private func finishDecode(_ key: NSData, image: UIImage?) {
        decodesInFlight.remove(key)
        if let image {
            thumbnails.setObject(image, forKey: key)
        } else {
            unusableTextures.setObject(NSNumber(value: true), forKey: key)
        }
        completedDecodes += 1
    }

    nonisolated private static func decodeThumbnail(from texture: Data) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(texture as CFData, sourceOptions),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0,
              width <= maximumSourceDimension, height <= maximumSourceDimension,
              width * height <= maximumSourcePixels else { return nil }
        let thumbnailOptions = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: thumbnailPixelSize,
        ] as CFDictionary
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions) else { return nil }
        return UIImage(cgImage: image)
    }
}

struct Avatar: View {
    var name: String
    var texture: Data?
    var size: CGFloat = 36
    var color: Color?
    var rounded = false

    private var initials: String {
        let parts = name.split(separator: " ").prefix(2)
        let letters = parts.compactMap { $0.first }.map { String($0).uppercased() }
        return letters.isEmpty ? "?" : letters.joined()
    }

    var body: some View {
        ZStack {
            if let texture, let image = AvatarImageCache.shared.thumbnail(for: texture) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                (color ?? Theme.color(for: name))
                Text(initials)
                    .font(.ui(size * 0.4, .bold))
                    .foregroundStyle(Theme.onAvatar)
            }
        }
        .frame(width: size, height: size)
        .clipShape(rounded ? AnyShape(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)) : AnyShape(Circle()))
    }
}

struct UserAvatar: View {
    var user: User
    var size: CGFloat = 36

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Avatar(name: user.name, texture: user.texture, size: size)
                .overlay(
                    Circle()
                        .strokeBorder(ringColor, lineWidth: user.isTalking ? 2.5 : 0)
                        .padding(-3)
                )
                .animation(ThemeMotion.animation(DesignMotion.fast), value: user.isTalking)
            if let badge = badgeSymbol {
                Image(systemName: badge.symbol)
                    .font(.icon(size * 0.3, .bold))
                    .foregroundStyle(Theme.onStatus)
                    .padding(3)
                    .background(badge.color, in: Circle())
                    .overlay(Circle().strokeBorder(Theme.background, lineWidth: 1.5))
                    .offset(x: 3, y: 3)
            }
        }
    }

    private var ringColor: Color {
        switch user.talkingContext {
        case .whisper, .shout: return Theme.whisper
        default: return Theme.speaking
        }
    }

    private var badgeSymbol: (symbol: String, color: Color)? {
        if user.isSelfDeafened || user.isDeafened { return ("speaker.slash.fill", user.isDeafened ? Theme.danger : Theme.muted) }
        if user.isSelfMuted || user.isMuted || user.isSuppressed { return ("mic.slash.fill", user.isMuted ? Theme.danger : Theme.muted) }
        if user.isLocallyMuted { return ("ear.trianglebadge.exclamationmark", Theme.warning) }
        return nil
    }
}

struct StatusDot: View {
    var color: Color
    var pulsing = false
    @State private var on = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .scaleEffect(pulsing && on ? 1.25 : 1)
            .opacity(pulsing && on ? 0.7 : 1)
            .onAppear {
                guard pulsing && !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { on = true }
            }
    }
}

struct Pill: View {
    var text: String
    var symbol: String?
    var color: Color = Theme.muted
    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol).font(.icon(10, .bold)) }
            Text(text).font(.caption.weight(.semibold))
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .foregroundStyle(color)
        .background(color.opacity(0.14), in: Capsule())
    }
}

struct SectionLabel: View {
    var text: String
    var body: some View {
        Text(text.uppercased())
            .font(.ui(11, .bold, relativeTo: .caption))
            .tracking(1.4)
            .foregroundStyle(Theme.muted)
    }
}

struct EmptyState: View {
    var symbol: String
    var title: String
    var message: String
    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.icon(36, .light))
                .foregroundStyle(Theme.muted)
            Text(title).font(.displayHeadline).foregroundStyle(Theme.ink)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
        }
        .padding(28)
        .frame(maxWidth: .infinity)
    }
}

struct LevelMeter: View {
    var level: Float
    var threshold: Float?
    var active = false

    private func fraction(_ db: Float) -> CGFloat {
        CGFloat(max(0, min(1, (db + 60) / 60)))
    }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.separator)
                Capsule()
                    .fill(active ? Theme.speaking : Theme.muted.opacity(0.6))
                    .frame(width: geo.size.width * fraction(level))
                    .animation(.linear(duration: 0.05), value: level)
                if let threshold {
                    Rectangle()
                        .fill(Theme.accent)
                        .frame(width: 2)
                        .offset(x: geo.size.width * fraction(threshold))
                }
            }
        }
        .frame(height: 6)
    }
}

struct ToastView: View {
    var notice: SessionNotice
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .foregroundStyle(color)
            Text(notice.text)
                .font(.subheadline)
                .foregroundStyle(Theme.ink)
                .lineLimit(2)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Theme.surfaceGradient, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.separator, lineWidth: 1))
        .shadow(color: Theme.shadow.opacity(0.12), radius: 12, y: 4)
        .padding(.horizontal, 16)
    }

    private var symbol: String {
        switch notice {
        case .userJoined: return "person.badge.plus"
        case .userLeft: return "person.badge.minus"
        case .userMoved: return "arrow.right.circle"
        case .permissionDenied: return "hand.raised"
        case .textMessage: return "bubble.left"
        case .disconnected: return "bolt.slash"
        case .connected: return "bolt"
        case .info: return "info.circle"
        }
    }

    private var color: Color {
        switch notice {
        case .permissionDenied, .disconnected: return Theme.danger
        case .userJoined, .connected: return Theme.speaking
        default: return Theme.muted
        }
    }
}

struct RoundIconButton: View {
    var symbol: String
    var label: String
    var active = false
    var activeColor: Color = Theme.accent
    var size: CGFloat = 46
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.icon(size * 0.4, .semibold))
                .frame(width: size, height: size)
                .foregroundStyle(active ? Theme.onStatus : Theme.ink)
                .background(active ? activeColor : Theme.surfaceElevated, in: Circle())
        }
        .buttonStyle(ThemePressStyle())
        .accessibilityLabel(label)
    }
}

struct HoldGesture: ViewModifier {
    var onPress: () -> Void
    var onRelease: () -> Void
    @GestureState private var isTouching = false
    @State private var isHolding = false

    func body(content: Content) -> some View {
        content
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($isTouching) { _, touching, _ in
                        touching = true
                    }
            )
            .onChange(of: isTouching) { _, touching in
                if touching {
                    beginHold()
                } else {
                    endHold()
                }
            }
            .onDisappear { endHold() }
    }

    private func beginHold() {
        guard !isHolding else { return }
        isHolding = true
        onPress()
    }

    private func endHold() {
        guard isHolding else { return }
        isHolding = false
        onRelease()
    }
}

extension View {
    func themedRows() -> some View {
        listRowBackground(Theme.surface).listRowSeparatorTint(Theme.separator)
    }

    func themedList() -> some View {
        scrollContentBackground(.hidden)
            .foregroundStyle(Theme.ink)
            .background(Theme.ambientGradient)
            .background(Theme.background)
    }

    func doneToolbar(_ dismiss: DismissAction) -> some View {
        toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }

    func onHold(onPress: @escaping () -> Void, onRelease: @escaping () -> Void) -> some View {
        modifier(HoldGesture(onPress: onPress, onRelease: onRelease))
    }

    func dismissKeyboardOnDownwardDrag(_ dismiss: @escaping () -> Void) -> some View {
        simultaneousGesture(
            DragGesture(minimumDistance: 8, coordinateSpace: .global)
                .onChanged { value in
                    let drag = value.translation
                    if drag.height > 12 && drag.height > abs(drag.width) * 1.3 { dismiss() }
                }
        )
    }

    func onSoftwareKeyboardChange(_ perform: @escaping (Bool) -> Void) -> some View {
        onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { notification in
            perform(SoftwareKeyboard.isShowing(notification))
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            perform(false)
        }
    }
}

enum SoftwareKeyboard {
    static let minimumVisibleHeight: CGFloat = 120

    static func isShowing(_ notification: Notification) -> Bool {
        guard let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return false }
        let screenHeight = (notification.object as? UIScreen)?.bounds.height ?? frame.maxY
        return screenHeight - frame.minY >= minimumVisibleHeight
    }

    static func dismiss() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

extension Binding where Value == Bool {
    init<Wrapped>(isPresent source: Binding<Wrapped?>) {
        self.init(
            get: { source.wrappedValue != nil },
            set: { presented in
                if !presented { source.wrappedValue = nil }
            }
        )
    }
}

enum Haptics {
    static func impact(_ style: UIImpactFeedbackGenerator.FeedbackStyle) {
        UIImpactFeedbackGenerator(style: style).impactOccurred()
    }

    static func selection() {
        UISelectionFeedbackGenerator().selectionChanged()
    }
}

struct ThemePressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .opacity(configuration.isPressed ? 0.86 : 1)
            .animation(reduceMotion ? nil : ThemeMotion.animation(DesignMotion.fast), value: configuration.isPressed)
    }
}

struct ThemePrimaryButtonStyle: ButtonStyle {
    var destructive = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.label)
            .foregroundStyle(destructive ? Theme.onStatus : Theme.onAccent)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(destructive ? Theme.danger : Theme.accent, in: RoundedRectangle(cornerRadius: Theme.radiusMedium))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.ink.opacity(0.08), lineWidth: 1))
            .opacity(isEnabled ? (configuration.isPressed ? 0.86 : 1) : 0.45)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .animation(reduceMotion ? nil : ThemeMotion.animation(DesignMotion.fast), value: configuration.isPressed)
    }
}

struct ThemeSegmentedPicker<Value: Hashable>: View {
    @Binding var selection: Value
    var values: [Value]
    var title: (Value) -> String
    @Namespace private var indicator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 2) {
            ForEach(values, id: \.self) { value in
                Button {
                    withAnimation(reduceMotion ? nil : ThemeMotion.animation()) { selection = value }
                } label: {
                    Text(title(value))
                        .font(.ui(12, selection == value ? .semibold : .medium, relativeTo: .caption))
                        .foregroundStyle(selection == value ? Theme.ink : Theme.body)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background {
                            if selection == value {
                                RoundedRectangle(cornerRadius: Theme.radiusSmall)
                                    .fill(Theme.surfaceElevated)
                                    .matchedGeometryEffect(id: "selection", in: indicator)
                            }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selection == value ? .isSelected : [])
            }
        }
        .padding(3)
        .background(Theme.surfaceSunken, in: RoundedRectangle(cornerRadius: Theme.radiusMedium))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.separator, lineWidth: 1))
    }
}

struct LabeledTextField: View {
    let label: String
    let placeholder: String
    @Binding var text: String

    var body: some View {
        LabeledContent(label) {
            TextField(label, text: $text, prompt: Text(placeholder).foregroundStyle(Theme.muted))
                .multilineTextAlignment(.trailing)
                .foregroundStyle(Theme.ink)
        }
    }
}
