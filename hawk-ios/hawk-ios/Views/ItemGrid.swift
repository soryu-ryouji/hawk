import SwiftUI
import UIKit

struct NetworkImage: View {
    let url: URL?
    var sessionToken: String = ""
    var mediaRevision: Int = 0
    var maxPixelSize: Int = 1024
    var contentMode: ContentMode = .fill
    var showsErrorDetails = false
    /// 预览页用下层缩略图 + 上层原图叠加时，加载状态统一交给原图层，避免两层占位重叠。
    var showsStatus = true
    /// 预览页的缩略图下层只做兜底，不铺底色，避免整页出现灰底。
    var background: Color?

    @State private var image: UIImage?
    @State private var failure: String?
    @State private var retryID = 0

    private struct LoadKey: Hashable {
        let url: String
        let sessionToken: String
        let mediaRevision: Int
        let maxPixelSize: Int
        let retryID: Int
    }

    var body: some View {
        Rectangle()
            .fill(
                background
                    ?? (contentMode == .fill ? Color(.secondarySystemBackground) : .clear)
            )
            .overlay {
                if url == nil {
                    Image(systemName: "doc").foregroundStyle(.secondary)
                } else if let image {
                    Image(uiImage: image)
                        .resizable()
                        .aspectRatio(contentMode: contentMode)
                } else if let failure {
                    if showsStatus {
                        VStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.title3)
                                .foregroundStyle(.secondary)
                                .accessibilityLabel("图片加载失败")
                            if showsErrorDetails {
                                Text(failure)
                                    .font(.footnote)
                                    .multilineTextAlignment(.center)
                                    .lineLimit(3)
                                Button("重试") { retryID += 1 }
                                    .buttonStyle(.bordered)
                                    .controlSize(.large)
                            }
                        }
                        .padding(8)
                    }
                } else if showsStatus, showsErrorDetails {
                    ProgressView()
                }
            }
            .clipped()
            .task(
                id: LoadKey(
                    url: url?.absoluteString ?? "", sessionToken: sessionToken,
                    mediaRevision: mediaRevision, maxPixelSize: maxPixelSize, retryID: retryID)
            ) {
                image = nil
                failure = nil
                guard let url else { return }
                do {
                    let loaded = try await ImageStore.shared.loadWithRetry(
                        for: url, maxPixelSize: maxPixelSize, sessionToken: sessionToken,
                        mediaRevision: mediaRevision, ignoringCache: retryID > 0)
                    guard !Task.isCancelled else { return }
                    withAnimation(.easeOut(duration: 0.15)) { image = loaded }
                } catch is CancellationError {
                    return
                } catch {
                    guard !Task.isCancelled else { return }
                    failure =
                        (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                }
            }
    }
}

private struct ItemCard: View {
    @Environment(PreviewCoordinator.self) private var preview
    let cell: GridLayout.Cell
    let title: String
    let thumbnailURL: URL?
    /// 与 thumbnailURL 的 512/1024 档位一致，参与 ImageStore 缓存隔离与降采样。
    let thumbnailPixelSize: Int
    let sessionToken: String
    let mediaRevision: Int
    let starCount: Int
    let onOpen: (CGRect?) -> Void
    let onSave: () -> Void
    let onShare: () -> Void
    let onInfo: () -> Void
    let onCopyName: () -> Void

    private var thumbnail: some View {
        NetworkImage(
            url: thumbnailURL, sessionToken: sessionToken, mediaRevision: mediaRevision,
            maxPixelSize: thumbnailPixelSize
        )
        .frame(width: cell.width, height: cell.height)
        .overlay(alignment: .topTrailing) {
            if starCount > 0 {
                Label("\(starCount)", systemImage: "star.fill")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.yellow)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 3)
                    .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 4))
                    .padding(4)
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if cell.item.resourceKind == .video {
                HStack(spacing: 4) {
                    Image(systemName: "play.fill").imageScale(.small)
                    if let duration = cell.item.media?.durationMs.flatMap(Format.duration) {
                        Text(duration).monospacedDigit()
                    }
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 5)
                .padding(.vertical, 3)
                .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 4))
                .padding(4)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: HawkTheme.thumbnailRadius))
        // 保留已加载的图片，回场时只恢复可见性。转场矩形不包含文件名。
        .opacity(preview.hidesSource && preview.activeKey == cell.item.key ? 0 : 1)
        .onGeometryChange(for: CGRect.self) {
            $0.frame(in: .global)
        } action: { frame in
            preview.reportCellFrame(frame, key: cell.item.key)
        }
    }

    var body: some View {
        Button {
            onOpen(preview.cellFrames[cell.item.key])
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                thumbnail
                Text(title)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.horizontal, 2)
            }
            .frame(width: cell.width, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityTitle)
        .accessibilityHint("打开预览")
        .contextMenu {
            Button("预览", systemImage: "eye") { onOpen(nil) }
            Button("保存到相册", systemImage: "square.and.arrow.down", action: onSave)
            Button("分享原文件", systemImage: "square.and.arrow.up", action: onShare)
            Button("素材信息", systemImage: "info.circle", action: onInfo)
            Divider()
            Button("复制名称", systemImage: "doc.on.doc", action: onCopyName)
        } preview: {
            NetworkImage(
                url: thumbnailURL, sessionToken: sessionToken, mediaRevision: mediaRevision,
                maxPixelSize: thumbnailPixelSize, contentMode: .fit
            )
            .frame(width: min(cell.width * 1.6, 320), height: min(cell.height * 1.6, 320))
        }
    }

    private var accessibilityTitle: String {
        var parts = [title]
        if cell.item.resourceKind == .video {
            parts.append("视频")
            if let duration = cell.item.media?.durationMs.flatMap(Format.duration) {
                parts.append("时长 \(duration)")
            }
        }
        if starCount > 0 { parts.append("\(starCount) 星") }
        parts.append(Format.dimensions(width: cell.item.width, height: cell.item.height))
        return parts.joined(separator: "，")
    }
}

struct ItemGridView: View {
    @Environment(PreviewCoordinator.self) private var preview
    @Environment(\.displayScale) private var displayScale
    let context: LibraryContext
    let store: GridStore
    let targetHeight: CGFloat
    let onOpen: (Int, CGRect?) -> Void
    let onInfo: (Int) -> Void
    let onSave: (SkeletonItem) -> Void
    let onShare: (SkeletonItem, String) -> Void
    let onCopyName: (String) -> Void

    @State private var rows: [GridLayout.Row] = []

    private struct LayoutKey: Hashable {
        let version: Int
        let width: CGFloat
        let target: CGFloat
    }

    var body: some View {
        GeometryReader { proxy in
            let width = max(1, proxy.size.width - HawkTheme.gridInset * 2)
            ScrollViewReader { scroller in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(rows) { row in
                            HStack(alignment: .top, spacing: HawkTheme.gridGap) {
                                ForEach(row.cells) { cell in
                                    card(for: cell)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .task(id: store.skeletonVersion) {
                                store.ensureWindow(row.indexRange)
                            }
                            .id(row.id)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(HawkTheme.gridInset)
                }
                .scrollIndicators(.hidden)
                .scrollDismissesKeyboard(.interactively)
                .contentMargins(.bottom, 16, for: .scrollContent)
                .scrollPosition(
                    id: Binding(
                        get: { store.scrollAnchor },
                        set: { store.updateScrollAnchor($0) }
                    ), anchor: .top
                )
                .refreshable { await context.refreshAll() }
                .onChange(of: preview.scrollRequest) { _, key in
                    guard let key,
                        let row = rows.first(where: { $0.cells.contains { $0.item.key == key } })
                    else { return }
                    scroller.scrollTo(row.id, anchor: .center)
                    preview.clearScrollRequest()
                }
                .task(
                    id: LayoutKey(version: store.layoutVersion, width: width, target: targetHeight)
                ) {
                    rows = GridLayout.rows(
                        store.displayItems, width: width, targetHeight: targetHeight,
                        gap: HawkTheme.gridGap)
                }
                .overlay {
                    if store.displayItems.isEmpty, store.error == nil {
                        if store.loading || store.firstPageLoading {
                            ProgressView()
                        } else {
                            emptyState
                        }
                    }
                }
            }
        }
    }

    private func card(for cell: GridLayout.Cell) -> some View {
        let detail = store.detail(for: cell.item)
        let title = ItemKey.displayName(item: cell.item, detail: detail)
        let thumbnailSize = ThumbnailSize.forGrid(
            cardWidth: cell.width, cardHeight: cell.height, scale: displayScale)
        return ItemCard(
            cell: cell, title: title,
            thumbnailURL: context.api.thumbnailURL(for: cell.item, size: thumbnailSize),
            thumbnailPixelSize: thumbnailSize.rawValue,
            sessionToken: context.api.sessionToken,
            mediaRevision: context.mediaRevision(for: cell.item),
            starCount: detail?.star ?? cell.item.star,
            onOpen: { frame in onOpen(cell.index, frame) },
            onSave: { onSave(cell.item) },
            onShare: { onShare(cell.item, title) },
            onInfo: { onInfo(cell.index) },
            onCopyName: { onCopyName(title) }
        )
    }

    @ViewBuilder
    private var emptyState: some View {
        if store.hasActiveFilters || !store.query.keywords.isEmpty {
            ContentUnavailableView {
                Label("没有匹配的素材", systemImage: "magnifyingglass")
            } actions: {
                Button("清除条件") {
                    store.clearFilters(keepingSearch: false)
                    store.submitSearch()
                }
            }
        } else if store.view == .trash {
            ContentUnavailableView("回收站为空", systemImage: "trash")
        } else {
            ContentUnavailableView("没有素材", systemImage: "photo.on.rectangle")
        }
    }
}
