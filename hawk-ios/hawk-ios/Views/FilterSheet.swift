import SwiftUI

struct FilterSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let store: GridStore

    @State private var star: Int?
    @State private var minSide: String
    @State private var maxSide: String
    @State private var color: String?
    @State private var sizeError: String?

    init(store: GridStore) {
        self.store = store
        _star = State(initialValue: store.query.star)
        _color = State(initialValue: store.query.color)
        if case .side(let min, let max) = store.query.size {
            _minSide = State(initialValue: min.map(String.init) ?? "")
            _maxSide = State(initialValue: max.map(String.init) ?? "")
        } else {
            _minSide = State(initialValue: "")
            _maxSide = State(initialValue: "")
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Picker("评分", selection: $star) {
                    Text("不限").tag(nil as Int?)
                    Text("未评分").tag(0)
                    ForEach(1...5, id: \.self) { value in
                        Text("\(value) 星").tag(value)
                    }
                }

                Section("短边（像素）") {
                    sizeField("最小", text: $minSide)
                    sizeField("最大", text: $maxSide)
                    if let sizeError {
                        Text(sizeError).font(.footnote).foregroundStyle(.red)
                    }
                }

                Section("颜色") {
                    LazyVGrid(
                        columns: Array(
                            repeating: GridItem(.flexible(minimum: 44), spacing: 4), count: 5),
                        spacing: 6
                    ) {
                        ForEach(HawkTheme.filterColors, id: \.hex) { swatch in
                            colorButton(hex: swatch.hex, name: swatch.name)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            .listSectionSpacing(.compact)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("筛选")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .cancel) { dismiss() }
                }
                if star != nil || !minSide.isEmpty || !maxSide.isEmpty || color != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("重置") {
                            star = nil
                            minSide = ""
                            maxSide = ""
                            color = nil
                            sizeError = nil
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("应用", role: .confirm, action: apply)
                }
            }
        }
        .presentationDetents(
            dynamicTypeSize.isAccessibilitySize ? [.large] : [.height(530), .large]
        )
        .presentationBackground(Color(.systemGroupedBackground))
        .presentationDragIndicator(.visible)
    }

    private func sizeField(_ title: String, text: Binding<String>) -> some View {
        HStack(spacing: 8) {
            Text(title)
            TextField("不限", text: text)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.trailing)
                .accessibilityLabel("\(title)短边，像素")
                .onChange(of: text.wrappedValue) { sizeError = nil }
            Menu {
                Button("不限") { text.wrappedValue = "" }
                ForEach([480, 720, 1080, 1440, 2160, 4320], id: \.self) { value in
                    Button(String(value)) { text.wrappedValue = String(value) }
                }
            } label: {
                Image(systemName: "chevron.up.chevron.down")
                    .font(.subheadline)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("选择\(title)短边")
        }
    }

    private func colorButton(hex: String, name: String) -> some View {
        let selected = color == hex
        return Button {
            color = selected ? nil : hex
        } label: {
            Circle()
                .fill(Color(hex: hex))
                .overlay(Circle().strokeBorder(.white.opacity(0.22), lineWidth: 1))
                .frame(width: 34, height: 34)
                .frame(width: 44, height: 44)
                .overlay {
                    if selected {
                        Circle().strokeBorder(.primary, lineWidth: 2)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(name)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func apply() {
        sizeError = nil
        let minValue = parse(minSide)
        let maxValue = parse(maxSide)
        if sizeError != nil { return }
        if let minValue, let maxValue, minValue > maxValue {
            sizeError = "最小短边不能大于最大短边"
            return
        }
        let size: SizeFilter? =
            (minValue == nil && maxValue == nil) ? nil : .side(min: minValue, max: maxValue)
        store.applyFilters(star: star, color: color, size: size)
        dismiss()
    }

    private func parse(_ text: String) -> Int? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let value = Int(trimmed), value > 0, value <= 99_999 else {
            sizeError = "请输入 1–99999 之间的整数"
            return nil
        }
        return value
    }
}
