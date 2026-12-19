import SwiftUI
import UIKit

struct GridScreen: View {
    let context: LibraryContext
    private let isRoot: Bool

    @State private var store: GridStore
    @Environment(PreviewCoordinator.self) private var preview
    @State private var showFilter = false
    @State private var showSearch = false
    @FocusState private var searchFocused: Bool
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
        VStack(spacing: 0) {
            if let label = context.scanningLabel {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(label)
                        .font(.caption)
                        .foregroundStyle(HawkTheme.fg1)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, HawkTheme.screenPadding)
                .padding(.vertical, 6)
                .background(HawkTheme.bg1)
            }

            if store.hasActiveFilters {
                ActiveFilterBar(store: store)
            }

            if let error = store.error {
                ErrorBanner(message: error) {
                    store.load()
                }
                .padding(.horizontal, HawkTheme.screenPadding)
                .padding(.top, 8)
            }

            if let target = store.lockedTarget {
                LockScreen(context: context, target: target) {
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
        .background(HawkTheme.bg0)
        .onGeometryChange(for: CGFloat.self) {
            $0.size.width
        } action: { width in
            availableWidth = width
        }
        .navigationTitle(store.viewTitle)
        .navigationBarTitleDisplayMode(isRoot ? .large : .inline)
        // 搜索用得少：默认不占位，点右上角放大镜才展开自绘搜索行（系统 searchable 会常驻一行）
        .safeAreaInset(edge: .top) {
            if showSearch {
                searchBar
            }
        }
        .toolbar { toolbar }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showSearch = true
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .accessibilityLabel("搜索")
            }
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

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(HawkTheme.fg1)
            TextField(
                "搜索名称与备注",
                text: Binding(
                    get: { store.searchText },
                    set: { store.setSearchText($0) })
            )
            .focused($searchFocused)
            .submitLabel(.search)
            .onSubmit { store.submitSearch() }
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            Button("取消") {
                store.setSearchText(store.query.keywords.joined(separator: " "))
                searchFocused = false
                showSearch = false
            }
            .font(.callout)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.ultraThinMaterial, in: Capsule())
        .padding(.horizontal, HawkTheme.screenPadding)
        .padding(.bottom, 6)
        .onAppear { searchFocused = true }
    }

    // MARK: - 工具栏

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            Menu {
                Section("排序") {
                    ForEach(SortChoice.all) { choice in
                        Button {
                            store.setSort(choice)
                        } label: {
                            if store.currentSort == choice {
                                Label(choice.label, systemImage: "checkmark")
                            } else {
                                Text(choice.label)
                            }
                        }
                    }
                }
                Section {
                    Button("筛选…", systemImage: "line.3.horizontal.decrease") {
                        showFilter = true
                    }
                    if store.hasActiveFilters {
                        Button("清除筛选", systemImage: "xmark.circle", role: .destructive) {
                            store.clearFilters()
                        }
                    }
                }
            } label: {
                Image(
                    systemName: store.hasActiveFilters
                        ? "line.3.horizontal.decrease.circle.fill"
                        : "line.3.horizontal.decrease.circle"
                )
            }
            .accessibilityLabel("排序与筛选")

            Menu {
                Button("刷新", systemImage: "arrow.clockwise") {
                    Task { await context.refreshAll() }
                }
                if store.view != .all {
                    Button("返回上层", systemImage: "chevron.up") {
                        store.navigateUp()
                    }
                }
                if let target = context.lockTarget(for: store.view),
                    context.isUnlocked(store.view)
                {
                    Button("重新锁定此\(target.dimension.title)", systemImage: "lock") {
                        context.relock(target)
                    }
                }
                Divider()
                Button("设置", systemImage: "gearshape") {
                    showSettings = true
                }
            } label: {
                Image(systemName: "ellipsis.circle")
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
            HStack(spacing: 8) {
                if let star = store.query.star {
                    FilterChip(label: star == 0 ? "未评分" : "\(star) 星") {
                        store.applyFilters(
                            star: nil, color: store.query.color, size: store.query.size)
                    }
                }
                if let size = store.query.size {
                    FilterChip(label: size.label) {
                        store.applyFilters(
                            star: store.query.star, color: store.query.color, size: nil)
                    }
                }
                if let color = store.query.color {
                    FilterChip(label: color, tint: Color(hex: color), showsDot: true) {
                        store.applyFilters(
                            star: store.query.star, color: nil, size: store.query.size)
                    }
                }
                Button("清除全部") {
                    store.clearFilters()
                }
                .font(.footnote)
                .foregroundStyle(HawkTheme.fg1)
            }
            .padding(.horizontal, HawkTheme.screenPadding)
        }
        .scrollIndicators(.hidden)
        .padding(.vertical, 8)
        .background(HawkTheme.bg1)
    }
}
