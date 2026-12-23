import SwiftUI
import UIKit

struct GridScreen: View {
    let context: LibraryContext
    private let isRoot: Bool

    @State private var store: GridStore
    @Environment(PreviewCoordinator.self) private var preview
    @State private var showImport = false
    @State private var showFilter = false
    @State private var showSettings = false
    @State private var exporter = MediaExporter()
    @State private var availableWidth: CGFloat = 0
    @AppStorage("hawk.ios.thumbSize") private var thumbSize = 0.0

    /// 未手工调过（0）时按实际可用宽度选择行高，分屏时不沿用整台 iPad 的密度。
    private var targetHeight: CGFloat {
        if thumbSize > 0 { return thumbSize }
        switch availableWidth {
        case 900...: return 240
        case 600..<900: return 200
        case 420..<600: return 160
        default: return 130
        }
    }

    init(context: LibraryContext, view: LibraryView, isRoot: Bool) {
        self.context = context
        self.isRoot = isRoot
        _store = State(initialValue: GridStore(context: context, view: view))
    }

    var body: some View {
        Group {
            if store.lockedTarget == nil {
                content
                    .searchable(
                        text: Binding(get: { store.searchText }, set: store.setSearchText),
                        placement: .toolbar, prompt: "名称或备注"
                    )
                    .searchToolbarBehavior(.minimize)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit(of: .search) { store.submitSearch() }
            } else {
                content
            }
        }
        .onGeometryChange(for: CGFloat.self) {
            $0.size.width
        } action: { width in
            availableWidth = width
        }
        .navigationTitle(store.view.title)
        .navigationBarTitleDisplayMode(isRoot ? .large : .inline)
        .toolbar { toolbar }
        .sheet(isPresented: $showImport) {
            PhotoImportSheet(context: context, view: store.view)
        }
        .sheet(isPresented: $showFilter) {
            FilterSheet(store: store)
        }
        .sheet(isPresented: $showSettings) {
            SettingsView(context: context)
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
        .hawkToast($exporter.toast)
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
        .task { store.startIfNeeded() }
        .task(id: store.layoutVersion) {
            #if DEBUG
                // 本地冒烟：布局就绪后自动打开首图预览，用于检查预览与缩放布局
                let env = ProcessInfo.processInfo.environment
                let previewMode = env["HAWK_IOS_DEBUG_PREVIEW"]
                if previewMode != nil, !store.displayItems.isEmpty {
                    openPreview(0, showsInfo: previewMode == "info", sourceFrame: nil)
                }
                if env["HAWK_IOS_DEBUG_SHEET"] == "filter" { showFilter = true }
                if env["HAWK_IOS_DEBUG_SHEET"] == "settings" { showSettings = true }
            #endif
        }
        .onChange(of: context.structureRevision) { _, _ in
            store.handleStructureChange()
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            if context.liveState == .reconnecting || context.scanningLabel != nil {
                LibraryStatus(context: context)
                    .padding(.vertical, 6)
            }

            if store.hasActiveFilters {
                ActiveFilterBar(store: store)
            }

            if let error = store.error {
                ErrorBanner(message: error, retry: store.load)
                    .padding(.horizontal)
            }

            if let target = store.lockedTarget {
                LockScreen(context: context, target: target, view: store.view) {
                    store.load()
                }
            } else {
                ItemGridView(
                    context: context,
                    store: store,
                    targetHeight: targetHeight,
                    onOpen: { openPreview($0, sourceFrame: $1) },
                    onInfo: { openPreview($0, showsInfo: true, sourceFrame: nil) },
                    onSave: { item in Task { await exporter.save(item, api: context.api) } },
                    onShare: { item, name in
                        Task { await exporter.share(item, name: name, api: context.api) }
                    },
                    onCopyName: copyName
                )
            }
        }
    }

    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if store.lockedTarget == nil {
                if context.allowsImport(into: store.view) {
                    Button("从相册导入", systemImage: "plus") { showImport = true }
                }
                Button(
                    "筛选",
                    systemImage: store.hasActiveFilters
                        ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease"
                ) { showFilter = true }
            }

            Menu {
                Menu("排序", systemImage: "arrow.up.arrow.down") {
                    Picker(
                        "排序",
                        selection: Binding(
                            get: { store.currentSort },
                            set: { if let choice = $0 { store.setSort(choice) } }
                        )
                    ) {
                        ForEach(SortChoice.all) { choice in
                            Text(choice.label).tag(Optional(choice))
                        }
                    }
                    .pickerStyle(.inline)
                }
                if store.hasActiveFilters {
                    Button("清除筛选", systemImage: "xmark.circle") { store.clearFilters() }
                }
                Button("刷新", systemImage: "arrow.clockwise") {
                    Task { await context.refreshAll() }
                }
                if store.view != .all {
                    Button("返回上层", systemImage: "chevron.up") {
                        store.navigateUp()
                    }
                }
                if context.isUnlocked(store.view) {
                    Button("重新锁定", systemImage: "lock") {
                        context.relock()
                    }
                }
                Divider()
                Button("设置", systemImage: "gearshape") {
                    showSettings = true
                }
            } label: {
                Image(systemName: "ellipsis")
            }
            .accessibilityLabel("更多")
        }
    }

    // MARK: - 动作

    private func openPreview(_ index: Int, showsInfo: Bool = false, sourceFrame: CGRect?) {
        preview.open(
            context: context, store: store, index: index, showsInfo: showsInfo,
            sourceFrame: sourceFrame)
    }

    private func copyName(_ name: String) {
        UIPasteboard.general.string = name
        Haptics.success()
        exporter.toast = "已复制名称"
    }
}

private struct ActiveFilterBar: View {
    let store: GridStore

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 16) {
                if let star = store.query.star {
                    filter(star == 0 ? "未评分" : "\(star) 星") {
                        store.applyFilters(
                            star: nil, color: store.query.color, size: store.query.size)
                    }
                }
                if let size = store.query.size {
                    filter(size.label) {
                        store.applyFilters(
                            star: store.query.star, color: store.query.color, size: nil)
                    }
                }
                if let color = store.query.color {
                    let name = HawkTheme.filterColors.first { $0.hex == color }?.name ?? color
                    filter(name, color: Color(hex: color)) {
                        store.applyFilters(
                            star: store.query.star, color: nil, size: store.query.size)
                    }
                }
            }
            .padding(.horizontal)
        }
        .scrollIndicators(.hidden)
    }

    private func filter(_ name: String, color: Color? = nil, clear: @escaping () -> Void)
        -> some View
    {
        Button(action: clear) {
            HStack(spacing: 5) {
                if let color {
                    Circle().fill(color).frame(width: 14, height: 14)
                        .overlay(Circle().stroke(.secondary, lineWidth: 0.5))
                }
                Text(name)
                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
            }
            .font(.subheadline)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("清除\(name)筛选")
    }
}
