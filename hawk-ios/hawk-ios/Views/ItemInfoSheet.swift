import SwiftUI

struct ItemInfoSheet: View {
    @Environment(\.dismiss) private var dismiss
    let item: Item?
    let fallback: SkeletonItem?
    let context: LibraryContext
    let error: String?
    let retry: () -> Void

    var body: some View {
        NavigationStack {
            List {
                if let fallback {
                    summary(fallback)
                        .listRowBackground(Color.clear)
                }
                if let item {
                    details(item)
                } else if let error {
                    ErrorBanner(message: error, retry: retry)
                } else if fallback != nil {
                    ProgressView().frame(maxWidth: .infinity)
                        .listRowBackground(Color.clear)
                } else {
                    Text("素材已不在当前视图中")
                }
            }
            .navigationTitle("素材信息")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func summary(_ source: SkeletonItem) -> some View {
        let dimensions = Format.dimensions(
            width: item?.width ?? source.width, height: item?.height ?? source.height)
        let rating = item?.star ?? source.star
        return VStack(spacing: 6) {
            NetworkImage(
                url: context.api.thumbnailURL(id: source.id, size: .large),
                sessionToken: context.api.sessionToken,
                mediaRevision: context.mediaRevision(for: source),
                contentMode: .fit, showsErrorDetails: true
            )
            .frame(height: 156)
            .padding(.bottom, 6)
            Text(ItemKey.displayName(item: source, detail: item))
                .font(.headline)
                .textSelection(.enabled)
            Text(
                "\(source.resourceKind.displayName) · \(dimensions) · \(Format.bytes(item?.size ?? source.size))"
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            if let item {
                Text(Format.date(milliseconds: item.modificationTime))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else if let duration = source.media?.durationMs.flatMap(Format.duration) {
                Text(duration).font(.footnote.monospacedDigit())
            }
            if rating > 0 {
                Text(String(repeating: "★", count: min(rating, 5)))
                    .foregroundStyle(.yellow)
                    .accessibilityLabel("\(rating) 星")
            }
        }
        .multilineTextAlignment(.center)
    }

    @ViewBuilder
    private func details(_ item: Item) -> some View {
        if let annotation = item.annotation, !annotation.isEmpty {
            Section("备注") {
                Text(annotation).textSelection(.enabled)
            }
        }
        if !item.categories.isEmpty || !item.tags.isEmpty || !item.folders.isEmpty {
            Section {
                if !item.categories.isEmpty {
                    LabeledContent("分类", value: item.categories.joined(separator: "、"))
                }
                if !item.tags.isEmpty {
                    LabeledContent("标签", value: item.tags.joined(separator: "、"))
                }
                if !item.folders.isEmpty {
                    LabeledContent(
                        "文件夹", value: item.folders.map(ItemKey.displayPath).joined(separator: "\n"))
                }
            }
        }
        if item.resourceKind == .video, let media = item.media {
            mediaSection(media)
        }
        if !item.palette.isEmpty {
            Section("调色板") {
                HStack(spacing: 2) {
                    ForEach(Array(item.palette.prefix(10).enumerated()), id: \.offset) { _, entry in
                        Color(hex: entry.color).accessibilityLabel(entry.color)
                    }
                }
                .frame(height: 32)
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }
        }
        if let source = item.url, !source.isEmpty, let url = URL(string: source) {
            Section("来源") { Link(source, destination: url) }
        }
        if !item.paths.isEmpty {
            Section("位置") {
                ForEach(item.paths, id: \.self) { path in
                    Text(ItemKey.displayPath(path))
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                }
            }
        }
    }

    private func mediaSection(_ media: MediaInfo) -> some View {
        Section("视频") {
            LabeledContent("状态", value: media.status.displayName)
            if let duration = media.durationMs.flatMap(Format.duration) {
                LabeledContent("时长", value: duration)
            }
            if let mimeType = media.mimeType, !mimeType.isEmpty {
                LabeledContent("格式", value: mimeType)
            }
            if let videoCodec = media.videoCodec, !videoCodec.isEmpty {
                LabeledContent("视频编码", value: videoCodec)
            }
            if let audioCodec = media.audioCodec, !audioCodec.isEmpty {
                LabeledContent("音频编码", value: audioCodec)
            }
            if let hasAudio = media.hasAudio {
                LabeledContent("音轨", value: hasAudio ? "有" : "无")
            }
        }
    }
}
