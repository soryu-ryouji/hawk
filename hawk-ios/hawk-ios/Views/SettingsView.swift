import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @AppStorage("hawk.ios.thumbSize") private var storedThumbSize = 0.0

    let context: LibraryContext

    private var thumbSize: Double {
        if storedThumbSize > 0 { return storedThumbSize }
        return horizontalSizeClass == .regular ? 240 : 130
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    NavigationLink {
                        libraryInfo
                    } label: {
                        Label(context.title, systemImage: "externaldrive")
                            .lineLimit(2)
                    }
                    Button("切换素材库", systemImage: "rectangle.2.swap") {
                        app.showConnectScreen()
                        dismiss()
                    }
                    Button("重新连接", systemImage: "arrow.clockwise") {
                        app.reconnect()
                        dismiss()
                    }
                }

                Section {
                    VStack(spacing: 8) {
                        LabeledContent(
                            "缩略图大小", value: storedThumbSize > 0 ? "\(Int(thumbSize))" : "自动")
                        Slider(
                            value: Binding(get: { thumbSize }, set: { storedThumbSize = $0 }),
                            in: 90...300, step: 5
                        )
                        .accessibilityLabel("缩略图大小")
                        .accessibilityValue(storedThumbSize > 0 ? "\(Int(thumbSize))" : "自动")
                    }
                    .padding(.vertical, 4)
                    if storedThumbSize > 0 {
                        Button("恢复自动大小") { storedThumbSize = 0 }
                    }
                }

                Section {
                    LabeledContent("hawk iOS", value: clientVersion)
                    if let version = context.library?.applicationVersion {
                        LabeledContent("桌面端", value: version)
                    }
                }

                Section {
                    Button("断开连接", role: .destructive) {
                        app.disconnect()
                        dismiss()
                    }
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
    }

    private var libraryInfo: some View {
        Form {
            Section {
                LabeledContent("连接方式", value: "局域网直连")
                LabeledContent("访问权限", value: context.accessLabel)
                LabeledContent("地址") {
                    Text(context.profile.url).textSelection(.enabled)
                }
            }
            Section {
                LabeledContent(
                    "素材数量", value: context.countsLoading ? "…" : context.counts.all.formatted())
                if let mode = context.library?.storageMode {
                    LabeledContent("元数据存储", value: storageLabel(mode))
                }
                if let scan = context.library?.scan {
                    LabeledContent(
                        "周期扫描",
                        value: scan.periodic ? (scan.interval.map { "每 \($0) 秒" } ?? "开启") : "关闭")
                }
                if let label = context.scanningLabel {
                    LabeledContent("后台任务", value: label)
                }
            }
        }
        .navigationTitle(context.title)
    }

    private func storageLabel(_ mode: String) -> String {
        switch mode {
        case "database": "SQLite（metadata.db）"
        case "toml": "TOML 文件"
        default: mode
        }
    }

    private var clientVersion: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(version) (\(build))"
    }
}
