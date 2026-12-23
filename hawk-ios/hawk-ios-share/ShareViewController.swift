import SwiftUI
import UIKit
import UniformTypeIdentifiers

@objc(ShareViewController)
final class ShareViewController: UIViewController {
    private var isFinishing = false

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        let providers = Self.imageProviders(from: extensionContext)
        let host = UIHostingController(
            rootView: ShareView(providers: providers) { [weak self] in self?.finish() })
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
    }

    private func finish() {
        guard !isFinishing else { return }
        isFinishing = true
        extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
    }

    private static func imageProviders(from context: NSExtensionContext?) -> [NSItemProvider] {
        let items = context?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        return items.flatMap { $0.attachments ?? [] }
            .filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
    }
}

private struct ShareView: View {
    let providers: [NSItemProvider]
    let onClose: () -> Void
    @State private var target: ShareModel?
    @State private var batch = PhotoImportModel()
    @State private var error: String?

    var body: some View {
        Group {
            if let target {
                PhotoImportView(
                    model: batch, targetLabel: target.targetLabel,
                    categories: target.categories, tags: target.tags,
                    upload: { image, destination in
                        try await target.client.upload(
                            fileURL: image.fileURL, filename: image.filename,
                            destination: destination)
                    }, onClose: onClose
                )
                .task { await batch.prepare(providers: providers, maxPixelSize: 4096) }
            } else {
                VStack(spacing: 16) {
                    if let error {
                        Text(error).multilineTextAlignment(.center)
                    } else {
                        ProgressView("正在连接素材库…")
                    }
                    Button(error == nil ? "取消" : "关闭", action: onClose)
                }
                .padding()
                .task {
                    do { target = try await ShareModel.connect() } catch {
                        self.error = error.localizedDescription
                    }
                }
            }
        }
    }
}
