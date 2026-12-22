import UIKit

final class ZoomingScrollView: UIScrollView, UIScrollViewDelegate {
    let zoomedContent: UIView
    var onZoomChange: ((CGFloat) -> Void)?
    var onSingleTap: (() -> Void)?

    static let maximumZoom: CGFloat = 6
    static let doubleTapZoom: CGFloat = 2.5
    static let zoomedThreshold: CGFloat = 1.01
    static let resetDuration: TimeInterval = 0.28

    private var contentAspectSize: CGSize = .zero
    private var laidOutBounds: CGSize = .zero
    private var reportedZoom: CGFloat = 1

    init(content: UIView) {
        zoomedContent = content
        super.init(frame: .zero)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = Self.maximumZoom
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        decelerationRate = .fast
        bouncesZoom = true
        backgroundColor = .clear
        addSubview(content)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)

        let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap(_:)))
        singleTap.numberOfTapsRequired = 1
        singleTap.require(toFail: doubleTap)
        addGestureRecognizer(singleTap)
    }

    required init?(coder: NSCoder) { nil }

    var isZoomedIn: Bool { zoomScale > Self.zoomedThreshold }

    func setContentAspectSize(_ size: CGSize) {
        guard size.width > 0, size.height > 0, size != contentAspectSize else { return }
        contentAspectSize = size
        relayoutContent()
    }

    func resetZoom(animated: Bool) {
        guard animated else {
            setZoomScale(minimumZoomScale, animated: false)
            centerContent()
            reportZoom()
            return
        }
        UIView.animate(withDuration: Self.resetDuration, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
            self.setZoomScale(self.minimumZoomScale, animated: false)
            self.centerContent()
        } completion: { _ in
            self.reportedZoom = self.zoomScale
            self.onZoomChange?(self.zoomScale)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != laidOutBounds {
            laidOutBounds = bounds.size
            relayoutContent()
        }
        centerContent()
        reportZoom()
    }

    private func relayoutContent() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let previousZoom = zoomScale
        zoomScale = 1
        zoomedContent.frame = CGRect(origin: .zero, size: fittedSize())
        contentSize = zoomedContent.frame.size
        if previousZoom > Self.zoomedThreshold {
            zoomScale = min(previousZoom, maximumZoomScale)
        }
        centerContent()
        reportZoom()
    }

    private func fittedSize() -> CGSize {
        guard contentAspectSize.width > 0, contentAspectSize.height > 0 else { return bounds.size }
        let scale = min(bounds.width / contentAspectSize.width, bounds.height / contentAspectSize.height)
        return CGSize(width: (contentAspectSize.width * scale).rounded(), height: (contentAspectSize.height * scale).rounded())
    }

    private func centerContent() {
        let horizontalInset = max(0, (bounds.width - zoomedContent.frame.width) / 2)
        let verticalInset = max(0, (bounds.height - zoomedContent.frame.height) / 2)
        let insets = UIEdgeInsets(top: verticalInset, left: horizontalInset, bottom: verticalInset, right: horizontalInset)
        if contentInset != insets { contentInset = insets }
    }

    private func reportZoom() {
        guard abs(zoomScale - reportedZoom) > 0.001 else { return }
        reportedZoom = zoomScale
        onZoomChange?(zoomScale)
    }

    @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
        if isZoomedIn {
            resetZoom(animated: true)
            return
        }
        let point = gesture.location(in: zoomedContent)
        let targetZoom = min(Self.doubleTapZoom, maximumZoomScale)
        let size = CGSize(width: bounds.width / targetZoom, height: bounds.height / targetZoom)
        let target = CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height)
        zoom(to: target, animated: true)
    }

    @objc private func handleSingleTap(_ gesture: UITapGestureRecognizer) {
        onSingleTap?()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { zoomedContent }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerContent()
        reportZoom()
    }

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        reportZoom()
    }
}
