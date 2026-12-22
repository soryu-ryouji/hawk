import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @State private var preview = PreviewCoordinator()

    var body: some View {
        ZStack {
            content
                .accessibilityHidden(preview.session != nil)
            if let session = preview.session {
                PreviewView(session: session)
                    .environment(preview)
                    .zIndex(1)
            }
        }
        .task { app.start() }
        .onChange(of: scenePhase) { _, phase in
            app.setBackgrounded(phase != .active)
            if phase == .active {
                Task { await app.context?.refreshIfStale() }
            }
        }
        .environment(preview)
    }

    @ViewBuilder
    private var content: some View {
        Group {
            switch app.phase {
            case .launching:
                ProgressView()
            case .connect:
                ConnectView()
            case .connecting:
                ConnectingScreen()
            case .ready:
                if let context = app.context {
                    AdaptiveLibraryView(context: context)
                } else {
                    ConnectView()
                }
            }
        }
    }
}

private struct ConnectingScreen: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(spacing: 20) {
            ProgressView(app.connectStatus ?? "正在连接…")
                .multilineTextAlignment(.center)
            Button("取消", action: app.disconnect)
                .buttonStyle(.bordered)
                .controlSize(.large)
        }
        .padding()
    }
}
