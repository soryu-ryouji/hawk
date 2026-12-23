import PhotosUI
import SwiftUI

struct PhotoImportSheet: View {
    @Environment(\.dismiss) private var dismiss
    let context: LibraryContext
    @State private var providers: [NSItemProvider] = []
    @State private var batch: PhotoImportModel

    init(context: LibraryContext, view: LibraryView) {
        self.context = context
        _batch = State(initialValue: PhotoImportModel(destination: ImportDestination(view: view)))
    }

    var body: some View {
        Group {
            if providers.isEmpty {
                PhotoPicker { selection in
                    if selection.isEmpty { dismiss() } else { providers = selection }
                }
            } else {
                PhotoImportView(
                    model: batch, targetLabel: context.title,
                    folders: context.importFolderPaths,
                    categories: context.categories.map(\.name).filter {
                        context.allowsImport(into: .category($0))
                    },
                    tags: context.tags.map(\.name).filter { context.allowsImport(into: .tag($0)) },
                    upload: context.uploadImage, onClose: { dismiss() }
                )
                .task { await batch.prepare(providers: providers) }
            }
        }
        .onDisappear {
            if batch.saved > 0 { context.itemsChanged() }
        }
    }
}

/// PHPicker 与分享扩展都提供 NSItemProvider，只读取用户本次选中的文件。
private struct PhotoPicker: UIViewControllerRepresentable {
    let onSelection: ([NSItemProvider]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onSelection: onSelection) }

    func makeUIViewController(context: Context) -> PHPickerViewController {
        var configuration = PHPickerConfiguration()
        configuration.filter = .images
        configuration.selectionLimit = PhotoImportModel.maxImages
        configuration.selection = .ordered
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: PHPickerViewController, context: Context) {}

    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        let onSelection: ([NSItemProvider]) -> Void

        init(onSelection: @escaping ([NSItemProvider]) -> Void) {
            self.onSelection = onSelection
        }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            onSelection(results.map(\.itemProvider))
        }
    }
}
