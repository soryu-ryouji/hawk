import SwiftUI

struct PhotoImportView: View {
    @Bindable var model: PhotoImportModel
    let targetLabel: String
    var folders: [String]? = nil
    let categories: [String]
    let tags: [String]
    let upload: PhotoImportModel.Upload
    let onClose: () -> Void
    @State private var saving = false

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("导入图片")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if case .finished = model.phase {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("完成", action: onClose)
                        }
                    } else {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(role: .cancel) {
                                model.discardImages()
                                onClose()
                            }
                        }
                        if model.phase == .ready {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("保存", role: .confirm) { saving = true }
                                    .disabled(saving || model.images.isEmpty)
                            }
                        }
                    }
                }
        }
        .background(Color(.systemGroupedBackground).ignoresSafeArea())
        .interactiveDismissDisabled(saving)
        .task(id: saving) {
            guard saving else { return }
            await model.upload(using: upload)
            saving = false
        }
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .preparing:
            ProgressView("正在读取图片…")
        case .ready:
            form
        case .uploading:
            ProgressView(value: Double(model.completed), total: Double(max(model.images.count, 1)))
            {
                Text("正在保存 \(model.completed) / \(model.images.count)")
            }
            .padding(32)
        case .finished:
            ContentUnavailableView {
                Label(
                    model.saved > 0 ? "已保存 \(model.saved) 张" : "已跳过 \(model.skipped) 张重复图片",
                    systemImage: "checkmark.circle")
            } description: {
                if model.saved > 0, model.skipped > 0 { Text("已跳过 \(model.skipped) 张重复图片") }
            }
        case .failed(let message):
            ContentUnavailableView {
                Label("无法保存", systemImage: "exclamationmark.triangle")
            } description: {
                if model.completed > 0 {
                    Text("已保存 \(model.saved) 张，跳过 \(model.skipped) 张")
                }
                Text(message)
            } actions: {
                if !model.images.isEmpty {
                    Button("重试") { saving = true }
                        .buttonStyle(.borderedProminent)
                        .disabled(saving)
                }
            }
        }
    }

    private var form: some View {
        Form {
            Section {
                if !targetLabel.isEmpty { LabeledContent("素材库", value: targetLabel) }
                if let folders {
                    NavigationLink {
                        ImportFolderList(paths: folders, selected: $model.destination.folderPath)
                    } label: {
                        let path = model.destination.folderPath
                        LabeledContent("文件夹", value: path.isEmpty ? "根目录" : path)
                    }
                }
                selectionLink("分类", names: categories, selected: $model.destination.categories)
                selectionLink("标签", names: tags, selected: $model.destination.tags)
            } header: {
                VStack(alignment: .leading, spacing: 8) {
                    if model.images.count > 1 { Text("\(model.images.count) 张") }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            ForEach(model.images) { image in
                                Image(uiImage: image.thumbnail)
                                    .resizable()
                                    .scaledToFill()
                                    .frame(width: 84, height: 84)
                                    .clipShape(RoundedRectangle(cornerRadius: 6))
                                    .accessibilityLabel(image.filename)
                            }
                        }
                    }
                }
                .padding(.bottom, 12)
            }
        }
    }

    @ViewBuilder
    private func selectionLink(_ title: String, names: [String], selected: Binding<Set<String>>)
        -> some View
    {
        if !names.isEmpty {
            NavigationLink {
                ImportSelectionView(title: title, names: names, selected: selected)
            } label: {
                LabeledContent(title, value: selected.wrappedValue.sorted().joined(separator: "、"))
                    .lineLimit(1)
            }
        }
    }
}

private struct ImportFolderList: View {
    @Environment(\.dismiss) private var dismiss
    let paths: [String]
    @Binding var selected: String
    @State private var search = ""

    private var results: [String] {
        search.isEmpty ? paths : paths.filter { $0.localizedStandardContains(search) }
    }

    var body: some View {
        List {
            if search.isEmpty { row("") }
            ForEach(results, id: \.self) { path in row(path) }
        }
        .navigationTitle("文件夹")
        .searchable(text: $search, prompt: "搜索文件夹")
        .overlay {
            if !search.isEmpty, results.isEmpty { ContentUnavailableView.search(text: search) }
        }
    }

    private func row(_ path: String) -> some View {
        Button {
            selected = path
            dismiss()
        } label: {
            HStack {
                Label(path.isEmpty ? "根目录" : path, systemImage: path.isEmpty ? "house" : "folder")
                Spacer()
                if selected == path { Image(systemName: "checkmark").foregroundStyle(.tint) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected == path ? .isSelected : [])
    }
}

private struct ImportSelectionView: View {
    let title: String
    let names: [String]
    @Binding var selected: Set<String>
    @State private var search = ""

    private var results: [String] {
        search.isEmpty ? names : names.filter { $0.localizedStandardContains(search) }
    }

    var body: some View {
        List(results, id: \.self, selection: $selected) { name in
            Text(name)
        }
        .environment(\.editMode, .constant(.active))
        .navigationTitle(title)
        .searchable(text: $search, prompt: "搜索\(title)")
        .overlay {
            if results.isEmpty { ContentUnavailableView.search(text: search) }
        }
    }
}
