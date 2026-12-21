import SwiftUI
import UIKit

struct ViewedImage: Identifiable {
    let id = UUID()
    let image: UIImage
}

struct ImageViewerScreen: View {
    let image: UIImage
    @Environment(\.dismiss) private var dismiss
    @State private var drag: CGSize = .zero
    @State private var isZoomedIn = false
    @State private var resetRequest = 0

    private var dragProgress: CGFloat { min(1, abs(drag.height) / 300) }

    var body: some View {
        ZStack {
            Color.black.opacity(1 - dragProgress * 0.7).ignoresSafeArea()
            ZoomableImage(image: image, resetRequest: resetRequest) { zoomed in
                isZoomedIn = zoomed
            }
            .ignoresSafeArea()
            .offset(drag)
            .scaleEffect(1 - dragProgress * 0.15)
            .gesture(dismissDrag, including: isZoomedIn ? .subviews : .all)
            VStack {
                HStack {
                    Spacer()
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.icon(15, .bold))
                            .foregroundStyle(.white)
                            .frame(width: 44, height: 44)
                            .background(.black.opacity(0.7), in: Circle())
                            .overlay(Circle().strokeBorder(.white.opacity(0.18)))
                            .contentShape(Circle().inset(by: -4))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close")
                    .accessibilityIdentifier("image-close")
                }
                Spacer()
                if isZoomedIn {
                    HStack {
                        Spacer()
                        Button { resetRequest += 1 } label: {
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
                        .accessibilityIdentifier("image-fit")
                        .transition(.opacity.combined(with: .scale(scale: 0.9)))
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 12)
            .opacity(1 - dragProgress)
            .animation(ThemeMotion.animation(DesignMotion.standard), value: isZoomedIn)
        }
        .statusBarHidden()
    }

    private var dismissDrag: some Gesture {
        DragGesture()
            .onChanged { drag = $0.translation }
            .onEnded { value in
                if abs(value.translation.height) > 120 {
                    dismiss()
                } else {
                    withAnimation(.spring(response: 0.3)) { drag = .zero }
                }
            }
    }
}

private struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    var resetRequest: Int
    var onZoomChange: (Bool) -> Void

    func makeUIView(context: Context) -> ZoomingScrollView {
        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        let scrollView = ZoomingScrollView(content: imageView)
        scrollView.setContentAspectSize(image.size)
        scrollView.isAccessibilityElement = true
        scrollView.accessibilityLabel = "Image"
        scrollView.accessibilityHint = "Pinch to zoom, double-tap to zoom in or back to fit"
        scrollView.accessibilityTraits = [.image, .allowsDirectInteraction]
        scrollView.accessibilityIdentifier = "image-zoom"
        return scrollView
    }

    func updateUIView(_ scrollView: ZoomingScrollView, context: Context) {
        let coordinator = context.coordinator
        coordinator.onZoomChange = onZoomChange
        scrollView.onZoomChange = { [weak coordinator] zoom in
            coordinator?.report(zoomedIn: zoom > ZoomingScrollView.zoomedThreshold)
        }
        if coordinator.handledResetRequest != resetRequest {
            coordinator.handledResetRequest = resetRequest
            scrollView.resetZoom(animated: true)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(handledResetRequest: resetRequest) }

    final class Coordinator {
        var handledResetRequest: Int
        var onZoomChange: ((Bool) -> Void)?
        private var reportedZoomedIn = false

        init(handledResetRequest: Int) {
            self.handledResetRequest = handledResetRequest
        }

        func report(zoomedIn: Bool) {
            guard zoomedIn != reportedZoomedIn else { return }
            reportedZoomedIn = zoomedIn
            onZoomChange?(zoomedIn)
        }
    }
}
