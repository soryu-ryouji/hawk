import SwiftUI

struct ErrorBanner: View {
    let message: String
    var retry: (() -> Void)?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
                .accessibilityHidden(true)
            Text(message)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let retry {
                Button("重试", action: retry)
                    .frame(minWidth: 44, minHeight: 44)
            }
        }
    }
}

struct LibraryStatus: View {
    let context: LibraryContext

    var body: some View {
        HStack(spacing: 8) {
            if context.liveState == .reconnecting {
                Label("正在重新连接…", systemImage: "wifi.exclamationmark")
            } else if let label = context.scanningLabel {
                ProgressView().controlSize(.small)
                Text(label)
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}

extension View {
    func hawkToast(_ text: Binding<String?>, bottomPadding: CGFloat = 24) -> some View {
        overlay(alignment: .bottom) {
            if let value = text.wrappedValue {
                Label(value, systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .glassEffect()
                    .padding(.bottom, bottomPadding)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .task(id: value) {
                        try? await Task.sleep(for: .seconds(1.8))
                        guard !Task.isCancelled else { return }
                        text.wrappedValue = nil
                    }
                    .allowsHitTesting(false)
            }
        }
        .animation(.easeOut(duration: 0.2), value: text.wrappedValue)
    }
}
