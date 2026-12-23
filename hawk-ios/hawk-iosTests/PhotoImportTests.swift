import ImageIO
import UIKit
import UniformTypeIdentifiers
import XCTest

@testable import hawk_ios

nonisolated final class PhotoImportTests: XCTestCase {
    func testDefaultDestinationTracksCurrentView() {
        XCTAssertEqual(ImportDestination(view: .folder("旅行/海边")).folderPath, "旅行/海边")
        XCTAssertEqual(ImportDestination(view: .category("风景")).categories, ["风景"])
        XCTAssertEqual(ImportDestination(view: .tag("夏天")).tags, ["夏天"])
        XCTAssertEqual(ImportDestination(view: .all), ImportDestination())
        XCTAssertEqual(ImportDestination(view: .untagged), ImportDestination())
    }

    func testMultipartUsesOneFileAndRepeatsMetadataFields() throws {
        let image = try makePNG()
        defer { try? FileManager.default.removeItem(at: image) }
        let body = image.deletingPathExtension().appendingPathExtension("body")
        defer { try? FileManager.default.removeItem(at: body) }
        try MultipartBody.write(
            to: body, boundary: "hawk-test", fileURL: image, filename: "海\"\r\n边.png",
            destination: ImportDestination(
                folderPath: "旅行/海边", categories: ["A", "B"], tags: ["夏天", "相机"]))
        let data = try Data(contentsOf: body)
        let text = String(decoding: data, as: UTF8.self)
        XCTAssertTrue(text.contains("name=\"folder_path\"\r\n\r\n旅行/海边\r\n"))
        XCTAssertTrue(text.contains("name=\"skip_existing\"\r\n\r\ntrue\r\n"))
        XCTAssertEqual(text.components(separatedBy: "name=\"categories\"").count, 3)
        XCTAssertEqual(text.components(separatedBy: "name=\"tags\"").count, 3)
        XCTAssertEqual(text.components(separatedBy: "name=\"file\"").count, 2)
        XCTAssertTrue(text.contains("filename=\"海边.png\"\r\nContent-Type: image/png"))
        XCTAssertNotNil(data.range(of: try Data(contentsOf: image)))
        XCTAssertTrue(text.hasSuffix("\r\n--hawk-test--\r\n"))
    }

    @MainActor
    func testRetryResumesAtFailureAndReleasesStagedFiles() async throws {
        let url = try makePNG()
        defer { try? FileManager.default.removeItem(at: url) }
        let batch = PhotoImportModel(destination: ImportDestination(folderPath: "相册"))
        await batch.prepare(providers: [provider(url), provider(url), provider(url)])
        XCTAssertEqual(batch.phase, .ready)
        let files = batch.images.map(\.fileURL)
        XCTAssertEqual(Set(files).count, 3)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(files.first)), try Data(contentsOf: url))
        var calls = [URL]()
        await batch.upload { image, destination in
            XCTAssertEqual(destination.folderPath, "相册")
            calls.append(image.fileURL)
            if calls.count == 2 { throw PhotoImportError("断线") }
            return false
        }
        guard case .failed = batch.phase else { return XCTFail("应保留失败状态") }
        XCTAssertEqual(batch.saved, 1)
        await batch.upload { image, _ in
            calls.append(image.fileURL)
            return calls.count == 3
        }
        XCTAssertEqual(batch.phase, .finished)
        XCTAssertEqual(batch.saved, 2)
        XCTAssertEqual(batch.skipped, 1)
        XCTAssertEqual(calls, [files[0], files[1], files[1], files[2]])
        XCTAssertTrue(files.allSatisfy { !FileManager.default.fileExists(atPath: $0.path) })
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }

    @MainActor
    func testCancellingConfirmationReleasesStagedCopy() async throws {
        let url = try makePNG()
        defer { try? FileManager.default.removeItem(at: url) }
        let batch = PhotoImportModel()
        await batch.prepare(providers: [provider(url)])
        let staged = try XCTUnwrap(batch.images.first?.fileURL)
        batch.discardImages()
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }

    @MainActor
    func testInvalidSelectionDoesNotSilentlyUploadPartialBatch() async throws {
        let url = try makePNG()
        defer { try? FileManager.default.removeItem(at: url) }
        for selection in [
            [provider(url), NSItemProvider()], Array(repeating: provider(url), count: 21),
        ] {
            let batch = PhotoImportModel()
            await batch.prepare(providers: selection)
            guard case .failed = batch.phase else { return XCTFail("无效选图不应允许保存") }
            XCTAssertTrue(batch.images.isEmpty)
            await batch.upload { _, _ in
                XCTFail("不应发起上传")
                return false
            }
        }
    }

    @MainActor
    func testHEICConversionPreservesResolutionExceptForExtensionLimit() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).heic")
        defer { try? FileManager.default.removeItem(at: url) }
        guard
            let destination = CGImageDestinationCreateWithURL(
                url as CFURL, UTType.heic.identifier as CFString, 1, nil)
        else { throw XCTSkip("运行环境不提供 HEIC 编码器") }
        CGImageDestinationAddImage(destination, try bitmap(width: 4608, height: 512), nil)
        guard CGImageDestinationFinalize(destination) else { throw XCTSkip("运行环境无法编码 HEIC") }
        for limit: Int? in [nil, 4096] {
            let image = try await ImportImageLoader.load(
                from: provider(url, type: .heic), maxPixelSize: limit)
            XCTAssertTrue(image.filename.hasSuffix(".png"))
            let source = try XCTUnwrap(CGImageSourceCreateWithURL(image.fileURL as CFURL, nil))
            XCTAssertEqual(CGImageSourceGetType(source) as String?, UTType.png.identifier)
            let result = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
            XCTAssertEqual(result.width, limit ?? 4608)
            XCTAssertLessThanOrEqual(image.thumbnail.size.width, 480)
        }
    }

    func testUploadUsesBearerAndTicketAndRequiresExplicitResult() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [UploadProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let file = try makePNG()
        defer { try? FileManager.default.removeItem(at: file) }
        for path in ["saved", "duplicate", "missing", "locked", "conflict"] {
            let base = try XCTUnwrap(URL(string: "https://hawk.invalid/\(path)"))
            let client = PhotoImportClient(baseURL: base, token: "access", session: session)
            do {
                let skipped = try await client.upload(
                    fileURL: file, filename: "test.png", destination: ImportDestination(),
                    unlock: "ticket")
                XCTAssertTrue(["saved", "duplicate"].contains(path))
                XCTAssertEqual(skipped, path == "duplicate")
            } catch let error as PhotoImportError {
                XCTAssertTrue(["locked", "missing", "conflict"].contains(path))
                if path == "locked" { XCTAssertTrue(error.message.contains("锁定")) }
                if path == "conflict" { XCTAssertEqual(error.message, "同名文件过多") }
            }
        }
    }

    private func bitmap(width: Int, height: Int) throws -> CGImage {
        let context = try XCTUnwrap(
            CGContext(
                data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        return try XCTUnwrap(context.makeImage())
    }

    private func makePNG() throws -> URL {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).png")
        let output = try XCTUnwrap(
            CGImageDestinationCreateWithURL(
                file as CFURL, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(output, try bitmap(width: 32, height: 32), nil)
        XCTAssertTrue(CGImageDestinationFinalize(output))
        return file
    }

    @MainActor
    private func provider(_ url: URL, type: UTType = .png) -> NSItemProvider {
        let provider = NSItemProvider()
        provider.registerFileRepresentation(
            forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all
        ) { complete in
            complete(url, false, nil)
            return nil
        }
        return provider
    }
}

nonisolated private final class UploadProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url else { return XCTFail("缺少上传地址") }
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertTrue(url.path.hasSuffix("/api/v1/item/upload"))
        XCTAssertNil(url.query)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Hawk-Unlock"), "ticket")
        let path = url.pathComponents[1]
        let body =
            switch path {
            case "saved": #"{"status":"success","data":{"skipped":false}}"#
            case "duplicate": #"{"status":"success","data":{"skipped":true}}"#
            case "locked": #"{"status":"error","error":{"code":"LOCKED"}}"#
            case "conflict":
                #"{"status":"error","error":{"code":"FILE_EXISTS","message":"同名文件过多"}}"#
            default: #"{"status":"success"}"#
            }
        let status = ["locked": 403, "conflict": 400][path] ?? 200
        let response = HTTPURLResponse(
            url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
