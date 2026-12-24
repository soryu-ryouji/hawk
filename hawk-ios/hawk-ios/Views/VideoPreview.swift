import AVKit
import Foundation
import Observation
import SwiftUI

/// 只由当前视频页持有。切页、关闭或退后台会立即暂停、释放 AVPlayer 并注销播放会话。
@MainActor
@Observable
final class VideoPlaybackController {
    private(set) var player: AVPlayer?
    private(set) var isLoading = false
    private(set) var error: String?
    private(set) var itemKey: String?

    private var requestID = UUID()
    private var session: PlaybackSession?
    private var api: APIClient?
    private var statusObservation: NSKeyValueObservation?

    func load(item: SkeletonItem, api: APIClient) async {
        stop()
        let requestID = UUID()
        self.requestID = requestID
        self.api = api
        itemKey = item.key
        isLoading = true
        do {
            let playback = try await api.createPlayback(id: item.id, path: item.path)
            guard !Task.isCancelled, self.requestID == requestID else {
                Self.release(playback, api: api)
                return
            }
            session = playback
            // 播放 URL 自带短期票据；不要通过私有 AVURLAsset 选项注入 AccessKey。
            let playerItem = AVPlayerItem(asset: AVURLAsset(url: playback.url))
            let player = AVPlayer(playerItem: playerItem)
            player.automaticallyWaitsToMinimizeStalling = true
            self.player = player
            player.play()
            isLoading = false
            statusObservation = playerItem.observe(\.status, options: [.new]) {
                [weak self] item, _ in
                guard item.status == .failed else { return }
                let message =
                    item.error?.localizedDescription
                    ?? "此视频无法播放，可能是格式或编码不受支持"
                Task { @MainActor [weak self] in
                    self?.reportFailure(message, requestID: requestID)
                }
            }
        } catch is CancellationError {
            guard self.requestID == requestID else { return }
            isLoading = false
        } catch {
            guard !Task.isCancelled, self.requestID == requestID else { return }
            isLoading = false
            self.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func stop(itemKey: String) {
        guard self.itemKey == itemKey else { return }
        stop()
    }

    func stop() {
        requestID = UUID()
        statusObservation?.invalidate()
        statusObservation = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        itemKey = nil
        isLoading = false
        error = nil
        if let session, let api {
            Self.release(session, api: api)
        }
        session = nil
        api = nil
    }

    private func reportFailure(_ message: String, requestID: UUID) {
        guard self.requestID == requestID else { return }
        player?.pause()
        error = message
    }

    private static func release(_ session: PlaybackSession, api: APIClient) {
        let ticket = session.ticket
        Task { try? await api.deletePlayback(ticket: ticket) }
    }
}

/// 邻页和当前页的加载占位都只读取缩略图，不创建 AVAsset，也不请求原文件。
struct VideoPosterPreview: View {
    let thumbnailURL: URL?
    let sessionToken: String
    let mediaRevision: Int
    var showsPlaySymbol = true

    var body: some View {
        NetworkImage(
            url: thumbnailURL, sessionToken: sessionToken, mediaRevision: mediaRevision,
            contentMode: .fit, showsErrorDetails: true
        )
        .overlay {
            if showsPlaySymbol {
                Image(systemName: "play.circle.fill")
                    .font(.system(size: 64))
                    .foregroundStyle(.white.opacity(0.9))
                    .shadow(radius: 12)
            }
        }
        .allowsHitTesting(false)
    }
}

struct ActiveVideoPreview: View {
    let item: SkeletonItem
    let api: APIClient
    let mediaRevision: Int
    let isActive: Bool
    let controller: VideoPlaybackController

    @State private var retryID = 0

    private struct LoadRequest: Hashable {
        let key: String
        let mediaRevision: Int
        let isActive: Bool
        let retryID: Int
    }

    var body: some View {
        ZStack {
            VideoPosterPreview(
                thumbnailURL: api.thumbnailURL(id: item.id, size: .large),
                sessionToken: api.sessionToken, mediaRevision: mediaRevision,
                showsPlaySymbol: controller.player == nil && !controller.isLoading
            )
            if let player = controller.player {
                VideoPlayerRepresentable(player: player)
            }
            if controller.isLoading {
                ProgressView()
                    .controlSize(.large)
                    .tint(.white)
                    .allowsHitTesting(false)
            }
            if let error = controller.error {
                Color.black.opacity(0.72)
                VStack(spacing: 12) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.title)
                    Text(error)
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                    Button("重新加载") { retryID += 1 }
                        .frame(minWidth: 120, minHeight: 44)
                }
                .foregroundStyle(.white)
                .padding(24)
            }
        }
        .task(
            id: LoadRequest(
                key: item.key, mediaRevision: mediaRevision, isActive: isActive, retryID: retryID)
        ) {
            guard isActive else {
                controller.stop()
                return
            }
            await controller.load(item: item, api: api)
        }
        .onDisappear {
            controller.stop(itemKey: item.key)
        }
    }
}

private struct VideoPlayerRepresentable: UIViewControllerRepresentable {
    let player: AVPlayer

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = false
        controller.videoGravity = .resizeAspect
        controller.view.backgroundColor = .clear
        controller.player = player
        return controller
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player {
            controller.player = player
        }
    }

    static func dismantleUIViewController(
        _ controller: AVPlayerViewController, coordinator: ()
    ) {
        controller.player?.pause()
        controller.player = nil
    }
}
