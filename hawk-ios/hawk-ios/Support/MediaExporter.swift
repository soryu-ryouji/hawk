import Foundation
import Observation
import SwiftUI
import UIKit

struct ShareFile: Identifiable {
    let id = UUID()
    let url: URL
}

/// 原文件导出：URLSession 直接下载到临时文件，相册保存与系统分享复用文件 URL。
@MainActor
@Observable
final class MediaExporter {
    private(set) var busyItemID: String?
    var toast: String?
    var error: String?
    var shareFile: ShareFile?

    var isBusy: Bool { busyItemID != nil }

    func isBusy(_ itemID: String) -> Bool { busyItemID == itemID }

    func save(_ item: SkeletonItem, api: APIClient) async {
        guard busyItemID == nil else { return }
        guard item.resourceKind == .image || item.resourceKind == .video else {
            Haptics.warning()
            error = PhotoSaveError.unsupported(item.resourceKind).errorDescription
            return
        }
        busyItemID = item.id
        defer { busyItemID = nil }
        do {
            let fileURL = try await api.downloadFile(item)
            defer { try? FileManager.default.removeItem(at: fileURL) }
            try Task.checkCancellation()
            try await PhotoSaver.save(fileURL, resourceKind: item.resourceKind)
            Haptics.success()
            toast = "已保存到相册"
        } catch is CancellationError {
            return
        } catch {
            Haptics.warning()
            self.error = message(for: error)
        }
    }

    func share(_ item: SkeletonItem, name: String, api: APIClient) async {
        guard busyItemID == nil else { return }
        busyItemID = item.id
        defer { busyItemID = nil }
        do {
            clearShare()
            let downloaded = try await api.downloadFile(item)
            do {
                try Task.checkCancellation()
                let url = try Self.stageForShare(downloaded, name: name)
                shareFile = ShareFile(url: url)
            } catch {
                try? FileManager.default.removeItem(at: downloaded)
                throw error
            }
        } catch is CancellationError {
            return
        } catch {
            Haptics.warning()
            self.error = message(for: error)
        }
    }

    func clearShare() {
        guard let shareFile else { return }
        self.shareFile = nil
        try? FileManager.default.removeItem(at: shareFile.url.deletingLastPathComponent())
    }

    func clearError() { error = nil }

    nonisolated static func stageForShare(_ downloaded: URL, name: String) throws -> URL {
        let filename = name.split(separator: "/").last.map(String.init) ?? "shared-file"
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("hawk-share", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let destination = directory.appendingPathComponent(filename)
        do {
            try FileManager.default.moveItem(at: downloaded, to: destination)
            return destination
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    private func message(for error: any Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
    }
}

/// 系统分享面板（UIActivityViewController）
struct ShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
