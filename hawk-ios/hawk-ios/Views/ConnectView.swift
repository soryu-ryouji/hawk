import SwiftUI
import UIKit

struct ConnectView: View {
    @Environment(AppModel.self) private var app
    @State private var formTarget: ProfileFormTarget?
    @State private var showScanner = false
    @State private var scanError: String?

    var body: some View {
        NavigationStack {
            List {
                if let error = app.lastError {
                    ErrorBanner(message: error)
                }

                if !app.connections.profiles.isEmpty {
                    Section("已保存") {
                        ForEach(app.connections.profiles) { profile in
                            profileRow(profile)
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    Button("删除", systemImage: "trash", role: .destructive) {
                                        app.deleteProfile(profile)
                                    }
                                    Button("编辑", systemImage: "pencil") {
                                        formTarget = ProfileFormTarget(profile: profile)
                                    }
                                    .tint(.accentColor)
                                }
                        }
                    }
                }

                Section {
                    Button {
                        showScanner = true
                    } label: {
                        Label("扫码连接", systemImage: "qrcode.viewfinder")
                            .labelStyle(.titleAndIcon)
                            .foregroundStyle(.white)
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.large)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                Section {
                    Button("从剪贴板导入", systemImage: "doc.on.clipboard", action: pastePairingCode)
                    Button("手动连接", systemImage: "square.and.pencil") {
                        formTarget = ProfileFormTarget(profile: nil)
                    }
                }
            }
            .navigationTitle("连接素材库")
            .sheet(item: $formTarget) { target in
                ProfileFormView(existing: target.profile, onSave: app.saveAndConnect)
            }
            .sheet(isPresented: $showScanner) {
                QRScannerSheet { code in
                    showScanner = false
                    handleScannedCode(code)
                }
            }
            .alert(
                "无法导入配对信息",
                isPresented: Binding(
                    get: { scanError != nil },
                    set: { if !$0 { scanError = nil } }
                )
            ) {
                Button("好") { scanError = nil }
            } message: {
                Text(scanError ?? "")
            }
        }
    }

    private func profileRow(_ profile: ConnectionProfile) -> some View {
        Button {
            app.connect(profile)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "externaldrive.connected.to.line.below")
                    .foregroundStyle(.tint)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(profile.displayName).font(.body.weight(.medium))
                    if profile.url != profile.displayName {
                        Text(profile.url).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                .lineLimit(1)
                .truncationMode(.middle)
                Spacer(minLength: 0)
                if app.connections.activeID == profile.id {
                    Image(systemName: "clock")
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("上次使用")
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func handleScannedCode(_ code: String) {
        do {
            let profile = try PairingPayload.decode(code).profile()
            app.saveAndConnect(profile)
        } catch {
            scanError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func pastePairingCode() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else {
            scanError = "剪贴板中没有配对信息"
            return
        }
        handleScannedCode(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

private struct ProfileFormTarget: Identifiable {
    let id = UUID()
    let profile: ConnectionProfile?
}
