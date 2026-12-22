import SwiftUI

struct ShareView: View {
    @Bindable var model: ShareModel
    let onCancel: () -> Void
    let onDone: () -> Void

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("保存到 hawk")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if case .finished = model.phase {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("完成", action: onDone)
                        }
                    } else {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(role: .cancel, action: onCancel)
                        }
                        if model.phase == .ready {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("保存", action: save).disabled(model.images.isEmpty)
                            }
                        }
                    }
                }
        }
        .preferredColorScheme(.dark)
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .preparing:
            ProgressView("正在读取图片…")
        case .ready:
            form
        case .uploading(let done, let total):
            ProgressView(value: Double(done), total: Double(max(total, 1))) {
                Text("正在保存 \(done) / \(total)")
            }
            .padding(32)
        case .finished(let saved, let skipped):
            ContentUnavailableView {
                Label(saved > 0 ? "已保存 \(saved) 张" : "没有新增图片", systemImage: "checkmark.circle")
            } description: {
                if skipped > 0 { Text("已跳过 \(skipped) 张重复图片") }
            }
        case .failed(let message):
            ContentUnavailableView {
                Label("无法保存", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                if !model.images.isEmpty {
                    Button("重试", action: save).buttonStyle(.borderedProminent)
                }
            }
        }
    }

    private var form: some View {
        Form {
            Section {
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
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            } header: {
                if model.images.count > 1 { Text("\(model.images.count) 张") }
            }
            Section {
                if !model.targetLabel.isEmpty {
                    LabeledContent("素材库", value: model.targetLabel)
                }
                selectionLink("分类", names: model.categories, selected: $model.selectedCategories)
                selectionLink("标签", names: model.tags, selected: $model.selectedTags)
            }
        }
    }

    @ViewBuilder
    private func selectionLink(_ title: String, names: [String], selected: Binding<Set<String>>)
        -> some View
    {
        if !names.isEmpty {
            NavigationLink {
                ShareSelectionView(title: title, names: names, selected: selected)
            } label: {
                LabeledContent(title, value: selected.wrappedValue.sorted().joined(separator: "、"))
                    .lineLimit(1)
            }
        }
    }

    private func save() {
        Task { _ = await model.upload() }
    }
}

private struct ShareSelectionView: View {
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
