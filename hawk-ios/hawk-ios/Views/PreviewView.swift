import SwiftUI
import UIKit

/// 图片按拖动主轴区分翻页和下拉关闭，放大后交给 ZoomableImage 平移。
/// 视频页的拖动全部由系统播放器处理。
struct PreviewView: View {
    @Environment(PreviewCoordinator.self) private var coordinator
    let session: PreviewCoordinator.Session
    private var context: LibraryContext { session.context }
    private var store: GridStore { session.store }
    @State private var index: Int
    @State private var showsChrome = true
    @State private var showsInfo: Bool
    @State private var detail: Item?
    @State private var detailError: String?
    /// hero 进度：0 = 停在源格子，1 = 全屏（入场/回场都由它驱动）
    @State private var present: CGFloat = 0
    @State private var exporter = MediaExporter()
    @State private var videoPlayback = VideoPlaybackController()
    @Environment(\.scenePhase) private var scenePhase

    // 当前页的缩放层：收场前归零，缩放状态用于让出外层单指手势
    @State private var zoom = ZoomController()
    @State private var zoomed = false

    @State private var dragMode: DragMode = .idle
    @State private var pageDrag: CGFloat = 0
    @State private var dismissDrag: DragGesture.Value?
    @State private var pageAnimating = false
    @State private var viewport: CGRect = .zero
    @State private var isClosing = false

    /// 拖动模式：拖动开始时按主轴锁定
    private enum DragMode { case idle, page, dismiss }

    private struct DetailRequest: Hashable {
        let index: Int
        let skeletonVersion: Int
        let key: String
    }

    /// 下拉到关闭阈值时，背景完全透明。
    private static let dismissDistance: CGFloat = 160
    private static let pageDistanceRatio: CGFloat = 0.18
    /// 甩动翻页阈值（预测位移占视口宽度的比例）：位移不够时靠速度也能翻，接近相册
    private static let pageFlickRatio: CGFloat = 0.45

    init(session: PreviewCoordinator.Session) {
        self.session = session
        _index = State(initialValue: session.index)
        _showsInfo = State(initialValue: session.showsInfo)
    }

    private var items: [SkeletonItem] { store.displayItems }
    private var currentItem: SkeletonItem? { store.item(at: index) }
    private var isVideo: Bool { currentItem?.resourceKind == .video }
    private var isImageZoomed: Bool { zoomed && currentItem?.resourceKind == .image }
    private var title: String {
        guard let item = currentItem else { return "" }
        return ItemKey.displayName(item: item, detail: detail)
    }

    private var dismissProgress: CGFloat {
        min(1, (dismissDrag?.translation.height ?? 0) / Self.dismissDistance)
    }

    private var scrimOpacity: Double { Double(present) * (1 - Double(dismissProgress)) }

    /// chrome 比 scrim 收得更快：开始下拉就淡出，避免文字压在半透明背景上
    private var chromeOpacity: Double { Double(present) * Double(max(0, 1 - dismissProgress * 2)) }

    private var contentScale: CGFloat { 1 - 0.4 * dismissProgress }

    private func dismissOffset(in size: CGSize) -> CGSize {
        guard let drag = dismissDrag else { return .zero }
        // 缩放围绕视口中心，补偿按下点与中心的距离，让手指始终压在原来的像素上。
        let shrink = 1 - contentScale
        return CGSize(
            width: drag.translation.width + (drag.startLocation.x - size.width / 2) * shrink,
            height: drag.translation.height + (drag.startLocation.y - size.height / 2) * shrink)
    }

    /// 相邻页之间的固定间距（只拉开页与页的步距，不改变图片尺寸，翻页时不会忽大忽小）
    private static let pageGap: CGFloat = 14

    private var contentCornerRadius: CGFloat { HawkTheme.thumbnailRadius * dismissProgress }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let hero = heroTransform(size: size, origin: proxy.frame(in: .global).origin)
            let offset = dismissOffset(in: size)
            let drag = dragGesture(size: size)
            let isImage = currentItem?.resourceKind == .image
            let canDrag = !isVideo && !showsInfo && !isClosing
            ZStack {
                // 背后的网格是真实视图（预览在根层 overlay，不是 modal）：scrim 渐隐即可露出
                Color.black
                    .opacity(scrimOpacity)
                    .ignoresSafeArea()

                carousel(size: size)
                    // 宽高分别插值：终点必然与格子逐像素重合（单一比例缩放遇到留白/方向不一致就会偏）
                    .scaleEffect(
                        x: hero.scaleX * contentScale, y: hero.scaleY * contentScale
                    )
                    .clipShape(
                        RoundedRectangle(
                            cornerRadius: contentCornerRadius, style: .continuous)
                    )
                    .offset(
                        x: hero.offset.width + offset.width,
                        y: hero.offset.height + offset.height
                    )

                if showsChrome || isVideo {
                    VStack(spacing: 0) {
                        topBar(size: size)
                        Spacer(minLength: 0)
                    }
                    .opacity(chromeOpacity)
                    .transition(.opacity)
                }
            }
            .overlay(alignment: .bottom) {
                if showsChrome && !isVideo {
                    bottomBar
                        .opacity(chromeOpacity)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .contentShape(Rectangle())
            .simultaneousGesture(drag, isEnabled: canDrag && isImage && !isImageZoomed)
            .gesture(drag, isEnabled: canDrag && !isImage)
        }
        .onAppear {
            coordinator.setActiveKey(store.item(at: index)?.key)
            withAnimation(.spring(response: 0.36, dampingFraction: 0.86)) { present = 1 }
        }
        .onChange(of: index) { _, _ in
            // 翻页即同步：源格子置空跟着当前图；同时让网格先把该行滚进视口，
            // 松手时无需再滚动（否则会看到背景跳一下）
            let key = store.item(at: index)?.key
            coordinator.setActiveKey(key)
            if let key { coordinator.requestCenterScroll(key) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { videoPlayback.stop() }
        }
        .onChange(of: currentItem?.key) { _, _ in
            zoom.reset()
            zoomed = false
        }
        .onDisappear {
            videoPlayback.stop()
        }
        .statusBarHidden(!showsChrome && !isVideo)
        .onGeometryChange(for: CGRect.self) {
            $0.frame(in: .global)
        } action: { frame in
            viewport = frame
        }
        .task(
            id: DetailRequest(
                index: index, skeletonVersion: store.skeletonVersion,
                key: currentItem?.key ?? "")
        ) {
            await loadDetail(for: index)
        }
        .sheet(isPresented: $showsInfo) {
            ItemInfoSheet(
                item: detail, fallback: currentItem, context: context, error: detailError
            ) {
                Task { await loadDetail(for: index) }
            }
        }
        .sheet(
            item: Binding(
                get: { exporter.shareFile },
                set: { file in
                    if let file { exporter.shareFile = file } else { exporter.clearShare() }
                })
        ) {
            ShareSheet(url: $0.url)
        }
        .hawkToast($exporter.toast, bottomPadding: 104)
        .alert(
            "操作失败",
            isPresented: Binding(
                get: { exporter.error != nil },
                set: { if !$0 { exporter.clearError() } }
            )
        ) {
            Button("好") { exporter.clearError() }
        } message: {
            Text(exporter.error ?? "")
        }
    }

    /// hero 转场：present=1 时是全屏原始状态；present=0 时把当前图片缩到源格子大小并平移过去。
    /// 无源格子（右键菜单打开）退化为轻微缩放淡入。
    /// hero 落点：宽高分别插值到源格子矩形，避免「单一比例缩放 + 留白」算偏；
    /// origin 用 overlay 的全局原点，抵消安全区造成的坐标偏移（否则会整体偏状态栏高度）。
    private func heroTransform(size: CGSize, origin: CGPoint)
        -> (scaleX: CGFloat, scaleY: CGFloat, offset: CGSize)
    {
        let currentKey = store.item(at: index)?.key
        let frame =
            currentKey.flatMap { coordinator.cellFrames[$0] }
            ?? (currentKey == session.key ? session.sourceFrame : nil)
        let viewport = CGRect(origin: origin, size: size)
        guard let frame, frame.width > 1, size.width > 1, viewport.intersects(frame),
            let item = store.item(at: index)
        else {
            let shrink = 1 - 0.08 * (1 - present)
            return (shrink, shrink, .zero)
        }
        let fitted = ZoomableImage.fittedSize(for: item.aspectRatio, in: size)
        let targetX = frame.width / max(fitted.width, 1)
        let targetY = frame.height / max(fitted.height, 1)
        let scaleX = targetX + (1 - targetX) * present
        let scaleY = targetY + (1 - targetY) * present
        let dx = (frame.midX - (origin.x + size.width / 2)) * (1 - present)
        let dy = (frame.midY - (origin.y + size.height / 2)) * (1 - present)
        return (scaleX, scaleY, CGSize(width: dx, height: dy))
    }

    /// 回场动画结束后再清空 session，避免缩略图闪烁。
    private func close() {
        guard !isClosing, !pageAnimating else { return }
        isClosing = true
        videoPlayback.stop()
        let sessionID = session.id
        let closingIndex = index
        let closingKey = store.item(at: index)?.key
        coordinator.beginClosing()
        // 先把缩放层归零（无动画）：hero 只做「全屏 → 源格子」这一层变换，
        // 否则内层缩放/平移会与外层 hero 叠乘，落点对不上。
        zoom.reset()
        zoomed = false
        // 当前图的格子不在可视区：先让网格滚过去，等布局把帧表填好再开始 hero
        let key = closingKey
        let needsScroll =
            key.map { key in
                coordinator.cellFrames[key].map { !viewport.intersects($0) } ?? true
            } ?? false
        if needsScroll, let key { coordinator.requestCenterScroll(key) }
        Task { @MainActor in
            if needsScroll, let key { await waitForVisibleCell(key) }
            guard coordinator.session?.id == sessionID else { return }
            guard index == closingIndex, store.item(at: index)?.key == closingKey else {
                isClosing = false
                return
            }
            withAnimation(.spring(response: 0.36, dampingFraction: 0.9)) {
                present = 0
                dismissDrag = nil
            } completion: {
                guard coordinator.session?.id == sessionID else { return }
                coordinator.close()
            }
        }
    }

    /// 离屏回场先等网格上报当前 key 的有效坐标；超时后由 heroTransform 居中淡出，
    /// 绝不退回首张图片的 sourceFrame。
    private func waitForVisibleCell(_ key: String) async {
        for _ in 0..<6 {
            if let frame = coordinator.cellFrames[key], viewport.intersects(frame) { return }
            try? await Task.sleep(nanoseconds: 50_000_000)
            if Task.isCancelled { return }
        }
    }

    // MARK: - 轮播

    /// 三段式画面：上一张 / 当前 / 下一张。仅当前页创建缩放视图并回传缩放状态，
    /// 相邻页只铺 1024 缩略图。
    private func carousel(size: CGSize) -> some View {
        let slots = [index - 1, index, index + 1].filter(items.indices.contains)
        return ZStack(alignment: .leading) {
            ForEach(slots, id: \.self) { slot in
                pageView(at: slot, size: size)
                    .frame(width: size.width, height: size.height)
                    .offset(
                        x: CGFloat(slot - index) * (size.width + Self.pageGap) + pageDrag)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .leading)
        .clipped()
    }

    private func pageView(at slot: Int, size: CGSize) -> some View {
        let item = items[slot]
        let isCurrent = slot == index
        let fitted = ZoomableImage.fittedSize(for: item.aspectRatio, in: size)
        return Group {
            switch item.resourceKind {
            case .image:
                ZStack {
                    Rectangle()
                        .fill(.black)
                        .frame(width: fitted.width, height: fitted.height)
                    // 相邻页只用 1024 缩略图；当前页再叠一层原图，原图未到或失败时仍有缩略图兜底。
                    NetworkImage(
                        url: context.api.thumbnailURL(id: item.id, size: .large),
                        sessionToken: context.api.sessionToken,
                        mediaRevision: context.mediaRevision(for: item),
                        contentMode: .fit, showsStatus: false, background: .clear
                    )
                    .allowsHitTesting(false)
                    if isCurrent {
                        ZoomableImage(
                            url: context.api.fileURL(id: item.id, path: item.path),
                            sessionToken: context.api.sessionToken,
                            mediaRevision: context.mediaRevision(for: item),
                            aspectRatio: item.aspectRatio,
                            zoomController: zoom,
                            onZoomChanged: { value in
                                guard isCurrent else { return }
                                zoomed = value
                                // 放大后清掉外层半截手势，避免页面/下拉停在半路
                                if value {
                                    pageDrag = 0
                                    dismissDrag = nil
                                    dragMode = .idle
                                }
                            },
                            onSingleTap: toggleChrome
                        )
                    }
                }
            case .video:
                if isCurrent {
                    ActiveVideoPreview(
                        item: item, api: context.api,
                        mediaRevision: context.mediaRevision(for: item),
                        isActive: scenePhase == .active && !isClosing, controller: videoPlayback)
                } else {
                    VideoPosterPreview(
                        thumbnailURL: context.api.thumbnailURL(id: item.id, size: .large),
                        sessionToken: context.api.sessionToken,
                        mediaRevision: context.mediaRevision(for: item))
                }
            default:
                ZStack {
                    NetworkImage(
                        url: context.api.thumbnailURL(id: item.id, size: .large),
                        sessionToken: context.api.sessionToken,
                        mediaRevision: context.mediaRevision(for: item), contentMode: .fit)
                    VStack(spacing: 8) {
                        Image(systemName: "doc")
                            .font(.largeTitle)
                        Text("暂不支持预览\(item.resourceKind.displayName)")
                            .font(.footnote)
                    }
                    .foregroundStyle(.white)
                    .padding(16)
                    .background(.black.opacity(0.65), in: RoundedRectangle(cornerRadius: 12))
                }
            }
        }
        .frame(width: size.width, height: size.height)
        .contentShape(Rectangle())
    }

    // MARK: - 拖动

    private func dragGesture(size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 6)
            .onChanged { value in
                guard !pageAnimating, !isImageZoomed else { return }
                if dragMode == .idle {
                    dragMode = mode(for: value.translation)
                }
                switch dragMode {
                case .page: updatePageDrag(value.translation.width, size: size)
                case .dismiss: dismissDrag = value.translation.height > 0 ? value : nil
                case .idle: break
                }
            }
            .onEnded { value in
                guard !pageAnimating, !isImageZoomed else {
                    dragMode = .idle
                    return
                }
                switch dragMode {
                case .page: endPageDrag(value, size: size)
                case .dismiss: endDismiss(value)
                case .idle: break
                }
                dragMode = .idle
            }
    }

    /// 主轴在拖动开始时锁定：水平翻页、竖直下拉关闭（放大时外层手势已经让出）
    private func mode(for translation: CGSize) -> DragMode {
        let horizontal = abs(translation.width) > abs(translation.height)
        return horizontal ? .page : .dismiss
    }

    // MARK: 轮播位移

    private func updatePageDrag(_ dx: CGFloat, size: CGSize) {
        if !canPage(towards: dx) {
            // 首尾页：橡皮筋抵抗，拖得越远越沉
            pageDrag = Self.rubberBand(dx, dimension: size.width)
        } else {
            pageDrag = dx
        }
    }

    private func endPageDrag(_ value: DragGesture.Value, size: CGSize) {
        let predicted = value.predictedEndTranslation.width
        if let direction = pageDirection(drag: pageDrag, predicted: predicted, size: size) {
            commitPageChange(by: direction, size: size, predicted: predicted)
        } else {
            withAnimation(Self.settleAnimation(from: pageDrag, to: 0, predicted: predicted)) {
                pageDrag = 0
            }
        }
    }

    private func endDismiss(_ value: DragGesture.Value) {
        if value.translation.height >= Self.dismissDistance
            || value.predictedEndTranslation.height > 280
        {
            close()
        } else {
            withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { dismissDrag = nil }
        }
    }

    // MARK: - 翻页

    /// 当前拖动方向是否还有相邻页可翻
    private func canPage(towards offset: CGFloat) -> Bool {
        offset < 0 ? index < items.count - 1 : index > 0
    }

    /// 位移或甩动是否够翻页；返回方向（1 = 下一张，-1 = 上一张）
    private func pageDirection(
        drag: CGFloat, predicted: CGFloat, size: CGSize, ratio: CGFloat = pageDistanceRatio
    ) -> Int? {
        let threshold = size.width * ratio
        let flick = size.width * Self.pageFlickRatio
        if drag < -threshold || predicted < -flick, index < items.count - 1, drag < 0 {
            return 1
        }
        if drag > threshold || predicted > flick, index > 0, drag > 0 {
            return -1
        }
        return nil
    }

    /// 完成翻页：轮播动画滑到位后切页并归零缩放（新页从原始比例开始）
    private func commitPageChange(by direction: Int, size: CGSize, predicted: CGFloat = 0) {
        let target = index + direction
        guard !pageAnimating, !isClosing, !showsInfo, items.indices.contains(target) else { return }
        pageAnimating = true
        videoPlayback.stop()
        let destination = -CGFloat(direction) * (size.width + Self.pageGap)
        withAnimation(Self.settleAnimation(from: pageDrag, to: destination, predicted: predicted)) {
            pageDrag = destination
        } completion: {
            // 翻页前把旧页的缩放归零：它马上变成相邻页，不能带着残留的缩放/平移
            zoom.reset()
            zoomed = false
            index = target
            pageDrag = 0
            pageAnimating = false
        }
    }

    /// 松手瞬间的速度折算成「占剩余距离的比例」，交给弹簧作为初速度——
    /// 否则快速甩动会先被动画从 0 加速，手感发闷。夹紧到 [-3, 3] 防止极端甩动过冲。
    private static func settleAnimation(
        from current: CGFloat, to target: CGFloat, predicted: CGFloat
    )
        -> Animation
    {
        let remaining = target - current
        let velocity =
            abs(remaining) > 1
            ? max(-3, min(3, (predicted - current) / remaining)) : 0
        return .interpolatingSpring(mass: 1, stiffness: 320, damping: 30, initialVelocity: velocity)
    }

    /// UIScrollView 式橡皮筋：越拖越沉，渐近到 dimension 的一半
    private static func rubberBand(_ offset: CGFloat, dimension: CGFloat) -> CGFloat {
        let sign: CGFloat = offset < 0 ? -1 : 1
        let limit = dimension * 0.55
        guard limit > 0 else { return 0 }
        let distance = abs(offset)
        return sign * (1 - 1 / (distance / limit + 1)) * limit
    }

    // MARK: - 工具栏

    private func topBar(size: CGSize) -> some View {
        HStack(spacing: 8) {
            Button("关闭预览", systemImage: "xmark") { close() }
                .labelStyle(.iconOnly)
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .controlSize(.large)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .truncationMode(.middle)
                if items.count > 1 {
                    Text("\(index + 1) / \(items.count)")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.white.opacity(0.8))
                        .minimumScaleFactor(0.75)
                }
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            if isVideo {
                if items.count > 1 {
                    HStack(spacing: 0) {
                        toolButton(title: "上一项", systemImage: "chevron.backward") {
                            commitPageChange(by: -1, size: size)
                        }
                        .disabled(index == 0)
                        toolButton(title: "下一项", systemImage: "chevron.forward") {
                            commitPageChange(by: 1, size: size)
                        }
                        .disabled(index >= items.count - 1)
                    }
                    .glassEffect()
                }
                Menu {
                    Button("素材信息", systemImage: "info.circle") { showsInfo = true }
                    Button("保存到相册", systemImage: "square.and.arrow.down", action: save)
                        .disabled(exporter.isBusy)
                    Button("分享原文件", systemImage: "square.and.arrow.up", action: share)
                        .disabled(exporter.isBusy)
                } label: {
                    Image(systemName: "ellipsis")
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                }
                .glassEffect()
                .accessibilityLabel("更多操作")
            }
        }
        .disabled(pageAnimating || isClosing || showsInfo)
        .foregroundStyle(.white)
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, isVideo ? 8 : 24)
        .background {
            LinearGradient(
                colors: [.black.opacity(0.75), .black.opacity(0.55), .clear],
                startPoint: .top, endPoint: .bottom
            )
            .ignoresSafeArea(edges: .top)
            .allowsHitTesting(false)
        }
    }

    private var bottomBar: some View {
        HStack(spacing: 12) {
            toolButton(
                title: "保存到相册", systemImage: "square.and.arrow.down",
                busy: exporter.busyItemID == currentItem?.id, action: save
            )
            .disabled(currentItem?.resourceKind != .image || exporter.isBusy)
            toolButton(title: "分享原文件", systemImage: "square.and.arrow.up", action: share)
                .disabled(exporter.isBusy)
            toolButton(title: "素材信息", systemImage: "info.circle") {
                showsInfo = true
            }
        }
        .disabled(pageAnimating || isClosing || showsInfo)
        .padding(.vertical, 4)
        .padding(.horizontal, 10)
        .glassEffect()
        .padding(.bottom, 18)
    }

    private func save() {
        guard let item = currentItem else { return }
        Task { await exporter.save(item, api: context.api) }
    }

    private func share() {
        guard let item = currentItem else { return }
        let name = ItemKey.displayName(item: item, detail: detail)
        Task { await exporter.share(item, name: name, api: context.api) }
    }

    private func toolButton(
        title: String, systemImage: String, busy: Bool = false, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Group {
                if busy {
                    ProgressView().controlSize(.small).tint(.white)
                } else {
                    Image(systemName: systemImage).font(.title3)
                }
            }
            .frame(minWidth: 48, minHeight: 44)
            .foregroundStyle(.white)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel(title)
    }

    private func toggleChrome() {
        withAnimation(.easeInOut(duration: 0.2)) { showsChrome.toggle() }
    }

    private func loadDetail(for index: Int) async {
        let requestedKey = store.item(at: index)?.key
        detail = nil
        detailError = nil
        do {
            let loaded = try await store.detail(at: index)
            guard !Task.isCancelled, self.index == index,
                store.item(at: index)?.key == requestedKey
            else { return }
            detail = loaded
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, self.index == index,
                store.item(at: index)?.key == requestedKey
            else { return }
            detailError =
                (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}

