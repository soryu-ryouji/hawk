import SwiftUI
import UIKit

/// 预览页里的缩放层：UIScrollView + UIImageView，双击/双指缩放与越界回弹都交给系统。
/// 只由当前页承载原图；相邻页与加载/失败兜底由 PreviewView 下层的 1024 缩略图提供，
/// 所以加载中或失败时图片层背景保持透明以透出缩略图；原图成功后改用既有暗底铺满 fitted 区域，
/// 避免含透明像素的原图透出底层缩略图形成重影。
///
/// 1x 时外层接收单指拖动，放大后由 UIScrollView 平移图片。
struct ZoomableImage: UIViewRepresentable {
    let url: URL?
    let sessionToken: String
    let mediaRevision: Int
    let aspectRatio: Double
    /// 只有当前页需要：收场前由预览侧无动画归零，避免缩放与 hero 两层变换叠加
    var zoomController: ZoomController?
    var onZoomChanged: (Bool) -> Void
    var onSingleTap: () -> Void

    func makeUIView(context: Context) -> ZoomableScrollView {
        let view = ZoomableScrollView()
        view.onZoomChanged = onZoomChanged
        view.onSingleTap = onSingleTap
        view.configure(
            url: url, aspectRatio: aspectRatio, sessionToken: sessionToken,
            mediaRevision: mediaRevision)
        zoomController?.attach(view)
        return view
    }

    func updateUIView(_ view: ZoomableScrollView, context: Context) {
        view.onZoomChanged = onZoomChanged
        view.onSingleTap = onSingleTap
        view.configure(
            url: url, aspectRatio: aspectRatio, sessionToken: sessionToken,
            mediaRevision: mediaRevision)
        zoomController?.attach(view)
    }

    static func dismantleUIView(_ uiView: ZoomableScrollView, coordinator: ()) {
        uiView.cancelLoading()
    }

    /// `scaledToFit` 的尺寸：按原图比例塞进可用区域，宽高都确定。
    /// 预览的 hero 落点也用同一份计算，保证缩放层与源格子严格对齐。
    static func fittedSize(for aspectRatio: Double, in size: CGSize) -> CGSize {
        guard size.width > 0, size.height > 0 else { return size }
        let aspect = aspectRatio > 0 ? CGFloat(aspectRatio) : 1
        let viewAspect = size.width / size.height
        if aspect > viewAspect {
            return CGSize(width: size.width, height: size.width / aspect)
        }
        return CGSize(width: size.height * aspect, height: size.height)
    }
}

/// 预览侧与当前页缩放视图之间的桥：标记 `weak`，页面切换后旧视图可正常释放。
final class ZoomController {
    private weak var scrollView: ZoomableScrollView?

    func attach(_ scrollView: ZoomableScrollView) {
        self.scrollView = scrollView
    }

    /// 无动画归零缩放与平移（回场 hero 开始前调用）
    func reset() {
        scrollView?.resetZoom()
    }
}

/// UIScrollView 子类：自己当 delegate，处理缩放几何、居中与手势。
final class ZoomableScrollView: UIScrollView, UIScrollViewDelegate {
    private static let maxScale: CGFloat = 6
    private static let doubleTapScale: CGFloat = 2.5

    var onZoomChanged: ((Bool) -> Void)?
    var onSingleTap: (() -> Void)?

    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let failureIcon = UIImageView()
    private let failureLabel = UILabel()
    private let retryButton = UIButton(type: .system)
    private var aspectRatio: CGFloat = 1
    private var fittedSize: CGSize = .zero
    private var loadedURL: URL?
    private var sessionToken = ""
    private var loadedRevision = 0
    private var didStartLoad = false
    private var loadTask: Task<Void, Never>?
    private var loadID = UUID()
    private var reportedZoomed = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        backgroundColor = .clear
        contentInsetAdjustmentBehavior = .never
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        scrollsToTop = false
        bounces = true
        bouncesZoom = true
        alwaysBounceHorizontal = false
        alwaysBounceVertical = false
        minimumZoomScale = 1
        maximumZoomScale = Self.maxScale
        // 1x 时关闭平移但不关闭整个滚动视图：isScrollEnabled = false 会让 scroll view
        // 不再接收触摸，双指捏合也一起失效。单独停用 pan，单指拖动交给外层轮播/下拉关闭。
        panGestureRecognizer.isEnabled = false

        imageView.backgroundColor = .clear
        imageView.contentMode = .scaleAspectFit
        addSubview(imageView)

        spinner.color = .secondaryLabel
        spinner.hidesWhenStopped = true
        addSubview(spinner)

        failureIcon.image = UIImage(systemName: "photo")
        failureIcon.tintColor = .tertiaryLabel
        failureIcon.contentMode = .scaleAspectFit
        failureIcon.isHidden = true
        addSubview(failureIcon)

        failureLabel.font = .preferredFont(forTextStyle: .footnote)
        failureLabel.textColor = .secondaryLabel
        failureLabel.adjustsFontForContentSizeCategory = true
        failureLabel.textAlignment = .center
        failureLabel.numberOfLines = 0
        failureLabel.isHidden = true
        addSubview(failureLabel)

        retryButton.setTitle("重新加载", for: .normal)
        retryButton.titleLabel?.adjustsFontForContentSizeCategory = true
        retryButton.titleLabel?.font = .preferredFont(forTextStyle: .body)
        retryButton.addTarget(self, action: #selector(handleRetry), for: .touchUpInside)
        retryButton.isHidden = true
        addSubview(retryButton)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
        let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap))
        singleTap.require(toFail: doubleTap)
        addGestureRecognizer(singleTap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func configure(url: URL?, aspectRatio: Double, sessionToken: String, mediaRevision: Int) {
        let credentialChanged = self.sessionToken != sessionToken
        self.sessionToken = sessionToken
        let ratio = aspectRatio > 0 ? CGFloat(aspectRatio) : 1
        if ratio != self.aspectRatio {
            self.aspectRatio = ratio
            setNeedsLayout()
        }
        if !didStartLoad || credentialChanged || url != loadedURL
            || mediaRevision != loadedRevision
        {
            didStartLoad = true
            loadedURL = url
            loadedRevision = mediaRevision
            load(url)
        }
    }

    func cancelLoading() {
        loadID = UUID()
        loadTask?.cancel()
        loadTask = nil
    }

    /// 无动画回到 1x 并居中（回场 hero 开始前调用）
    func resetZoom() {
        setZoomScale(1, animated: false)
        updateCentering()
        updateZoomState()
    }

    // MARK: - 布局

    override func layoutSubviews() {
        super.layoutSubviews()
        let fitted = ZoomableImage.fittedSize(
            for: Double(aspectRatio), in: bounds.size)
        guard fitted.width > 1, fitted.height > 1 else { return }
        if fitted != fittedSize {
            // 视口尺寸变了（旋转/分屏）：旧的缩放与平移量对不上新几何，回到原始比例
            fittedSize = fitted
            if zoomScale != 1 {
                setZoomScale(1, animated: false)
            }
            imageView.frame = CGRect(origin: .zero, size: fitted)
            contentSize = fitted
        }
        spinner.center = CGPoint(x: bounds.midX, y: bounds.midY)
        let failureWidth = min(320, max(0, bounds.width - 48))
        let labelSize = failureLabel.sizeThatFits(
            CGSize(width: failureWidth, height: .greatestFiniteMagnitude))
        failureIcon.frame = CGRect(
            x: bounds.midX - 16, y: bounds.midY - 76, width: 32, height: 32)
        failureLabel.frame = CGRect(
            x: bounds.midX - failureWidth / 2, y: failureIcon.frame.maxY + 10,
            width: failureWidth, height: labelSize.height)
        retryButton.frame = CGRect(
            x: bounds.midX - 70, y: failureLabel.frame.maxY + 8, width: 140, height: 44)
        updateCentering()
    }

    /// 图片小于视口的方向用对称 contentInset 居中；只有超出视口的方向才可平移。
    private func updateCentering() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let insetX = max(0, (bounds.width - contentSize.width) / 2)
        let insetY = max(0, (bounds.height - contentSize.height) / 2)
        let insets = UIEdgeInsets(top: insetY, left: insetX, bottom: insetY, right: insetX)
        if contentInset != insets {
            contentInset = insets
        }
        var target = contentOffset
        let minX = -insetX
        let maxX = max(minX, contentSize.width - bounds.width + insetX)
        let minY = -insetY
        let maxY = max(minY, contentSize.height - bounds.height + insetY)
        if minX == maxX { target.x = minX }
        if minY == maxY { target.y = minY }
        if target != contentOffset {
            setContentOffset(target, animated: false)
        }
    }

    // MARK: - 加载

    private func load(_ url: URL?, ignoringCache: Bool = false) {
        loadTask?.cancel()
        let requestID = UUID()
        loadID = requestID
        imageView.image = nil
        // 加载中/失败时保持透明，让下层 1024 缩略图继续可见。
        imageView.backgroundColor = .clear
        showFailure(nil)
        guard let url else {
            spinner.stopAnimating()
            showFailure("图片地址无效")
            return
        }
        spinner.startAnimating()
        let credential = sessionToken
        let revision = loadedRevision
        loadTask = Task { [weak self] in
            do {
                let image = try await ImageStore.shared.loadWithRetry(
                    for: url, maxPixelSize: 4096, sessionToken: credential,
                    mediaRevision: revision, ignoringCache: ignoringCache)
                guard !Task.isCancelled, let self, self.loadID == requestID else { return }
                self.spinner.stopAnimating()
                // 原图成功后才铺不透明底色；fitted 区域内遮住底层缩略图，透明 PNG/WebP 显示正常暗底。
                self.imageView.backgroundColor = UIColor(HawkTheme.bg2)
                self.imageView.image = image
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, let self, self.loadID == requestID else { return }
                self.spinner.stopAnimating()
                let message =
                    (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                self.showFailure(message)
            }
        }
    }

    private func showFailure(_ message: String?) {
        if message != nil {
            // 失败时撤掉暗底，继续透出下层缩略图。
            imageView.backgroundColor = .clear
        }
        failureIcon.isHidden = message == nil
        failureLabel.isHidden = message == nil
        failureLabel.text = message
        retryButton.isHidden = message == nil || loadedURL == nil
        setNeedsLayout()
    }

    @objc private func handleRetry() {
        Haptics.tap()
        load(loadedURL, ignoringCache: true)
    }

    // MARK: - 缩放 / 手势

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        imageView
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        updateCentering()
        updateZoomState()
    }

    func scrollViewDidEndZooming(
        _ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat
    ) {
        updateZoomState()
    }

    /// 跨过 1x 时回调一次；放大后立即打开平移，让单指拖动图片可用
    private func updateZoomState() {
        let zoomed = zoomScale > 1.001
        panGestureRecognizer.isEnabled = zoomed
        if zoomed != reportedZoomed {
            reportedZoomed = zoomed
            onZoomChanged?(zoomed)
        }
    }

    @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
        guard imageView.image != nil else { return }
        Haptics.tap()
        guard zoomScale <= 1.001 else {
            setZoomScale(1, animated: true)
            return
        }
        // 以双击点为锚放大：zoom(to:) 内部按 rect 的尺寸推算目标倍率
        let point = gesture.location(in: imageView)
        let target = Self.doubleTapScale
        var rect = CGRect(origin: .zero, size: imageView.bounds.size)
        rect.size.width /= target
        rect.size.height /= target
        rect.origin = CGPoint(x: point.x - rect.width / 2, y: point.y - rect.height / 2)
        zoom(to: rect, animated: true)
    }

    @objc private func handleSingleTap() {
        onSingleTap?()
    }
}
