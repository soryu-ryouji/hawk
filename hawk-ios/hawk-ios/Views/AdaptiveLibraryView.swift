import SwiftUI

struct AdaptiveLibraryView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let context: LibraryContext

    // 导航状态提升到容器，iPad 分栏与单栏 Tab 切换时不再回到默认首页。
    @State private var tab: LibraryTab
    @State private var selection: LibraryView
    @State private var browsePath: [LibraryView]

    init(context: LibraryContext) {
        self.context = context
        var initialTab: LibraryTab = .library
        var initialSelection: LibraryView = .all
        var initialPath: [LibraryView] = []
        #if DEBUG
            // 本地冒烟：直接落到指定 Tab / 文件夹，省去手动点击
            let env = ProcessInfo.processInfo.environment
            if let folder = env["HAWK_IOS_DEBUG_FOLDER"], !folder.isEmpty {
                initialTab = .browse
                initialSelection = .folder(folder)
                initialPath = [initialSelection]
            } else if env["HAWK_IOS_DEBUG_TAB"] == "browse" {
                initialTab = .browse
            }
        #endif
        _tab = State(initialValue: initialTab)
        _selection = State(initialValue: initialSelection)
        _browsePath = State(initialValue: initialPath)
    }

    var body: some View {
        Group {
            if horizontalSizeClass == .regular {
                PadLibraryView(context: context, selection: $selection)
            } else {
                PhoneLibraryView(
                    context: context, tab: $tab, browsePath: $browsePath, selection: $selection)
            }
        }
        .onChange(of: horizontalSizeClass) { _, sizeClass in
            let phoneSelection: LibraryView = tab == .library ? .all : (browsePath.last ?? .all)
            if sizeClass == .regular {
                selection = phoneSelection
            } else if selection != phoneSelection {
                // 只有 regular 侧栏实际改变了选择才重建路径；浏览根页和 .all 路径原样保留。
                if selection == .all, tab == .library {
                    browsePath = []
                } else {
                    tab = .browse
                    browsePath = [selection]
                }
            }
        }
    }
}

// MARK: - iPhone

private enum LibraryTab: Hashable {
    case library
    case browse
}

private struct PhoneLibraryView: View {
    let context: LibraryContext
    @Binding var tab: LibraryTab
    @Binding var browsePath: [LibraryView]
    @Binding var selection: LibraryView

    var body: some View {
        TabView(selection: $tab) {
            Tab("素材", systemImage: "photo.on.rectangle", value: LibraryTab.library) {
                NavigationStack {
                    GridScreen(context: context, view: .all, isRoot: true)
                }
            }
            Tab("浏览", systemImage: "folder", value: LibraryTab.browse) {
                NavigationStack(path: $browsePath) {
                    BrowseScreen(context: context, active: nil) { view in
                        selection = view
                        browsePath.append(view)
                    }
                    .navigationDestination(for: LibraryView.self) { view in
                        GridScreen(context: context, view: view, isRoot: false)
                    }
                }
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .onChange(of: tab) { _, tab in
            selection = tab == .library ? .all : (browsePath.last ?? .all)
        }
        .onChange(of: browsePath) { _, path in
            selection = path.last ?? .all
        }
    }
}

// MARK: - iPad

private struct PadLibraryView: View {
    let context: LibraryContext
    @Binding var selection: LibraryView
    @State private var columnVisibility: NavigationSplitViewVisibility = .detailOnly

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            NavigationStack {
                BrowseScreen(context: context, active: selection) { view in
                    selection = view
                }
            }
            .navigationSplitViewColumnWidth(min: 250, ideal: 290, max: 360)
        } detail: {
            NavigationStack {
                GridScreen(context: context, view: selection, isRoot: true)
                    // 换视图即换浏览状态；滚动位置由 context 记住，切回来仍在原处
                    .id(selection)
            }
        }
        .navigationSplitViewStyle(.balanced)
        .onGeometryChange(for: Bool.self) { proxy in
            proxy.size.width > proxy.size.height
        } action: { landscape in
            // 横屏常驻侧栏；竖屏收起，把宽度留给网格（detail 工具栏的系统按钮可随时拉出）
            columnVisibility = landscape ? .all : .detailOnly
        }
    }
}
