import Foundation

extension ImportDestination {
    nonisolated init(view: LibraryView) {
        self.init()
        switch view {
        case .folder(let path): folderPath = path
        case .category(let name): categories.insert(name)
        case .tag(let name): tags.insert(name)
        default: break
        }
    }
}

extension LibraryContext {
    func allowsImport(into view: LibraryView) -> Bool {
        canImport && view != .trash && (!isLocked(view) || isUnlocked(view))
    }

    var importFolderPaths: [String] {
        var paths: [String] = []
        func append(_ node: FolderNode) {
            guard allowsImport(into: .folder(node.path)) else { return }
            paths.append(node.path)
            for child in node.children { append(child) }
        }
        for node in folders?.children ?? [] { append(node) }
        return paths
    }

    func uploadImage(_ image: ImportImageLoader.Loaded, to destination: ImportDestination)
        async throws -> Bool
    {
        // 上传期间可能收到 locks.changed，逐张确认权限并取当前票据。
        guard canImport else { throw PhotoImportError("当前连接没有导入权限") }
        guard allowsImport(into: .folder(destination.folderPath)),
            destination.categories.allSatisfy({ allowsImport(into: .category($0)) }),
            destination.tags.allSatisfy({ allowsImport(into: .tag($0)) })
        else { throw PhotoImportError("目标已锁定，请先解锁") }

        let client = PhotoImportClient(baseURL: api.baseURL, token: api.sessionToken)
        return try await client.upload(
            fileURL: image.fileURL, filename: image.filename,
            destination: destination, unlock: tickets.headerValue())
    }
}
