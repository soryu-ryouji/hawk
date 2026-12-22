import SwiftUI

struct ProfileFormView: View {
    @Environment(\.dismiss) private var dismiss
    let existing: ConnectionProfile?
    let onSave: (ConnectionProfile) -> Void

    @State private var name: String
    @State private var url: String
    @State private var accessKey: String
    @State private var error: String?

    init(
        existing: ConnectionProfile?,
        onSave: @escaping (ConnectionProfile) -> Void
    ) {
        self.existing = existing
        self.onSave = onSave
        _name = State(initialValue: existing?.name ?? "")
        _url = State(initialValue: existing?.url ?? "")
        _accessKey = State(initialValue: existing?.accessKey ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("地址") {
                        TextField("192.168.1.5", text: $url)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    LabeledContent("AccessKey") {
                        SecureField("hk_…", text: $accessKey)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    LabeledContent("名称") {
                        TextField("选填", text: $name)
                    }
                }
                .multilineTextAlignment(.trailing)

                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(existing == nil ? "手动连接" : "编辑连接")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存并连接", action: save)
                        .disabled(!canSave)
                }
            }
        }
    }

    private var canSave: Bool {
        !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !accessKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func save() {
        var profile = existing ?? ConnectionProfile(kind: .lan, url: "")
        profile.kind = .lan
        profile.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.url = url.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.accessKey = accessKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if var components = URLComponents(string: profile.url) {
            components.query = nil
            components.fragment = nil
            profile.url = components.string ?? profile.url
        }
        do {
            _ = try profile.baseURL()
        } catch {
            self.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return
        }
        onSave(profile)
        dismiss()
    }
}
