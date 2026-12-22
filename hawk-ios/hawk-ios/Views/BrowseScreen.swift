import SwiftUI

struct BrowseScreen: View {
    let context: LibraryContext
    var active: LibraryView?
    let onSelect: (LibraryView) -> Void

    @State private var expandedFolders: Set<String> = []
    @State private var showSettings = false

    var body: some View {
        List {
            if active == nil && (context.liveState == .reconnecting || context.scanningLabel != nil)
            {
                LibraryStatus(context: context)
            }

            Section {
                ForEach([LibraryView.all, .root, .uncategorized, .untagged, .trash]) { view in
                    BrowseRow(
                        context: context, view: view,
                        count: context.countsLoading ? nil : context.counts.count(for: view),
                        active: active, onSelect: onSelect)
                }
            }

            if let folders = context.folders?.children, !folders.isEmpty {
                Section("文件夹") {
                    ForEach(folders) { node in
                        FolderRow(
                            context: context, node: node, depth: 0, active: active,
                            expanded: $expandedFolders, onSelect: onSelect)
                    }
                }
            }
            if !context.categories.isEmpty {
                Section("分类") {
                    ForEach(context.categories) { category in
                        BrowseRow(
                            context: context, view: .category(category.name), count: category.count,
                            active: active, onSelect: onSelect)
                    }
                }
            }
            if !context.tags.isEmpty {
                Section("标签") {
                    ForEach(context.tags) { tag in
                        BrowseRow(
                            context: context, view: .tag(tag.name), count: tag.count,
                            active: active, onSelect: onSelect)
                    }
                }
            }
            if context.taxonomyLoading && context.folders == nil {
                ProgressView().frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
            }
        }
        .navigationTitle(context.title)
        .navigationBarTitleDisplayMode(active == nil ? .large : .inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("设置", systemImage: "gearshape") { showSettings = true }
            }
        }
        .sheet(isPresented: $showSettings) {
            SettingsView(context: context)
        }
        .onChange(of: active, initial: true) { _, value in
            guard case .folder(var path) = value else { return }
            while let slash = path.lastIndex(of: "/") {
                path = String(path[..<slash])
                expandedFolders.insert(path)
            }
        }
    }
}

private struct BrowseRow: View {
    let context: LibraryContext
    let view: LibraryView
    let count: Int?
    let active: LibraryView?
    var name: String?
    let onSelect: (LibraryView) -> Void

    var body: some View {
        let selected = view == active
        let unlocked = context.isUnlocked(view)
        Button {
            onSelect(view)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: view.icon)
                    .frame(width: 24)
                    .foregroundStyle(.tint)
                    .accessibilityHidden(true)
                Text(name ?? view.title)
                    .fontWeight(selected ? .semibold : .regular)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if context.isLocked(view) {
                    Image(systemName: unlocked ? "lock.open.fill" : "lock.fill")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel(unlocked ? "已解锁" : "已锁定")
                }
                Spacer(minLength: 4)
                if let count {
                    Text(count, format: .number)
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .contentTransition(.numericText())
                        .accessibilityLabel("\(count) 项")
                }
                if selected {
                    Image(systemName: "checkmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.tint)
                        .accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowInsets(.vertical, 0)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            if unlocked {
                Button("重新锁定", systemImage: "lock") {
                    Haptics.tap()
                    context.relock()
                }
            }
        }
    }
}

private struct FolderRow: View {
    let context: LibraryContext
    let node: FolderNode
    let depth: Int
    let active: LibraryView?
    @Binding var expanded: Set<String>
    let onSelect: (LibraryView) -> Void

    private var isExpanded: Bool { expanded.contains(node.path) }
    private var canExpand: Bool {
        !node.children.isEmpty
            && (!context.folderIsLocked(node.path) || context.isUnlocked(folder: node.path))
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                BrowseRow(
                    context: context, view: .folder(node.path), count: node.count,
                    active: active, name: node.name, onSelect: onSelect)
                if canExpand {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            if isExpanded {
                                expanded.remove(node.path)
                            } else {
                                expanded.insert(node.path)
                            }
                        }
                    } label: {
                        Image(systemName: "chevron.right")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(isExpanded ? "折叠子文件夹" : "展开子文件夹")
                }
            }
            .padding(.leading, CGFloat(min(depth, 5)) * 14)

            // 重新锁定后保留展开记录，但不显示子树。
            if canExpand && isExpanded {
                ForEach(node.children) { child in
                    FolderRow(
                        context: context, node: child, depth: depth + 1, active: active,
                        expanded: $expanded, onSelect: onSelect)
                }
            }
        }
        .listRowInsets(.vertical, 0)
    }
}
