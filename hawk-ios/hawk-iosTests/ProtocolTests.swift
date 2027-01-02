import XCTest

@testable import hawk_ios

nonisolated final class PairingPayloadTests: XCTestCase {
    func testDecodesV3AndDeduplicatesLanCandidates() throws {
        let payload = """
            {
              "v": 3,
              "target_library_id": "library-1",
              "access_key": "hk_secret",
              "lan_endpoints": [
                "http://192.168.1.5:27375",
                "http://192.168.1.5:27375",
                "http://10.0.0.5:27375"
              ]
            }
            """
        let profile = try PairingPayload.decode(payload).profile()
        XCTAssertEqual(profile.kind, .lan)
        XCTAssertEqual(profile.url, "http://192.168.1.5:27375")
        XCTAssertEqual(profile.accessKey, "hk_secret")
        XCTAssertEqual(profile.urls?.count, 2)
        XCTAssertEqual(try profile.candidateBaseURLs().count, 2)
    }

    func testDefaultsMissingSchemeToHTTP() throws {
        let payload = """
            {
              "v": 3,
              "access_key": "hk_lan",
              "lan_endpoints": ["192.168.1.8:27375"]
            }
            """
        let profile = try PairingPayload.decode(payload).profile()
        XCTAssertEqual(try profile.baseURL().absoluteString, "http://192.168.1.8:27375")
    }

    func testOmittedPortUsesDefaultPeerPort() throws {
        let profile = ConnectionProfile(kind: .lan, url: "192.168.1.8")
        XCTAssertEqual(try profile.baseURL().absoluteString, "http://192.168.1.8:27375")
        let explicit = ConnectionProfile(kind: .lan, url: "http://192.168.1.8:28000")
        XCTAssertEqual(try explicit.baseURL().absoluteString, "http://192.168.1.8:28000")
    }

    func testRejectsMissingAccessKeyAndEndpoints() {
        let missingKey = """
            {
              "v": 3,
              "lan_endpoints": ["http://192.168.1.8:27375"]
            }
            """
        XCTAssertThrowsError(try PairingPayload.decode(missingKey).profile()) { error in
            XCTAssertEqual(
                (error as? ConnectionError)?.errorDescription,
                "配对二维码缺少 AccessKey")
        }
        let missingEndpoint = """
            {
              "v": 3,
              "access_key": "hk_secret"
            }
            """
        XCTAssertThrowsError(try PairingPayload.decode(missingEndpoint).profile()) { error in
            XCTAssertEqual(
                (error as? ConnectionError)?.errorDescription,
                "配对二维码缺少局域网地址")
        }
    }

    func testRejectsUnsupportedVersion() {
        let unsupported = """
            {
              "v": 2,
              "access_key": "hk_secret",
              "lan_endpoints": ["http://192.168.1.8:27375"]
            }
            """
        XCTAssertThrowsError(try PairingPayload.decode(unsupported)) { error in
            XCTAssertEqual(
                (error as? ConnectionError)?.errorDescription,
                "二维码版本不支持，请升级 hawk iOS 客户端")
        }
    }
}

nonisolated final class APIContractTests: XCTestCase {
    func testOnlyCompleteDownloadsSurviveValidation() throws {
        let manager = FileManager.default
        let file = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: file) }
        let url = try XCTUnwrap(URL(string: "https://example.org/file"))
        func response(_ status: Int, headers: [String: String] = [:]) throws -> HTTPURLResponse {
            try XCTUnwrap(
                HTTPURLResponse(
                    url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers))
        }
        let complete = try response(200)
        let ranged = try response(200, headers: ["Content-Range": "bytes 0-1/4"])
        let partial = try response(206)
        for (reply, size) in [(partial, 2), (ranged, 2), (complete, 4), (complete, 1)] {
            try Data([1, 2]).write(to: file)
            XCTAssertThrowsError(
                try APIClient.checkedDownload(file, response: reply, expectedSize: Int64(size)))
            XCTAssertFalse(manager.fileExists(atPath: file.path))
        }
        try Data([1, 2]).write(to: file)
        XCTAssertEqual(
            try APIClient.checkedDownload(file, response: complete, expectedSize: 2), file)
        XCTAssertEqual(try Data(contentsOf: file), Data([1, 2]))
    }

    func testUnsupportedItemsAndFailedVideoSkipThumbnailRequests() throws {
        let api = APIClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.org")),
            credentials: SessionCredentials(token: "test"))
        func item(_ kind: ResourceKind, _ status: MediaStatus? = nil) -> SkeletonItem {
            let media = status.map {
                MediaInfo(
                    status: $0, durationMs: nil, mimeType: nil, videoCodec: nil,
                    audioCodec: nil, hasAudio: nil)
            }
            return SkeletonItem(
                id: "id", path: "test", resourceKind: kind, width: 0, height: 0, star: 0,
                size: 4, media: media)
        }
        XCTAssertNil(api.thumbnailURL(for: item(.document)))
        XCTAssertNil(api.thumbnailURL(for: item(.audio)))
        XCTAssertNil(api.thumbnailURL(for: item(.video, .failed)))
        XCTAssertNotNil(api.thumbnailURL(for: item(.video, .pending)))
        XCTAssertNotNil(api.thumbnailURL(for: item(.video, .ready)))
        XCTAssertNotNil(api.thumbnailURL(for: item(.image)))
    }

    func testMediaAndEventRequestsUseBearerWithoutCredentialInURL() throws {
        let api = APIClient(
            baseURL: try XCTUnwrap(URL(string: "http://127.0.0.1:32123")),
            credentials: SessionCredentials(token: "access-key"))
        let request = try XCTUnwrap(api.eventRequest())
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-key")
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
        XCTAssertEqual(request.url?.path, "/api/v1/events")
        XCTAssertEqual(request.url?.query?.contains("access-key"), false)

        let media = try XCTUnwrap(api.fileURL(id: "item/with space", path: "clips/a image.mov"))
        XCTAssertEqual(media.query?.contains("access-key"), false)
        XCTAssertEqual(media.query?.contains("unlock="), false)
        let query = URLComponents(url: media, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query?.first(where: { $0.name == "id" })?.value, "item/with space")
        XCTAssertEqual(
            query?.first(where: { $0.name == "path" })?.value, "clips/a image.mov")
    }

    func testItemListRequestUsesCurrentSnakeCaseFields() throws {
        var request = ItemListRequest()
        request.categoriesMatch = "any"
        request.minSideGte = 720
        request.minWidth = 1280
        request.maxHeight = 4096
        request.foldersExact = true
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: encoder.encode(request)) as? [String: Any])
        XCTAssertEqual(object["categories_match"] as? String, "any")
        XCTAssertEqual(object["min_side_gte"] as? Int, 720)
        XCTAssertEqual(object["min_width"] as? Int, 1280)
        XCTAssertEqual(object["max_height"] as? Int, 4096)
        XCTAssertEqual(object["folders_exact"] as? Bool, true)
    }

    func testLibraryScanIntervalIsDecodedInSeconds() throws {
        let data = Data(#"{"periodic":true,"interval":60}"#.utf8)
        let scan = try JSONDecoder().decode(ScanInfo.self, from: data)
        XCTAssertTrue(scan.periodic)
        XCTAssertEqual(scan.interval, 60)
    }
}

nonisolated final class LanConnectionInfoTests: XCTestCase {
    func testResolvesProfileFromV3ConnectionInfo() throws {
        let data = Data(
            #"{"protocol":3,"peer_id":"peer-1","name":"desktop","library_name":"照片库","peer_port":27375,"target_library_id":"library-lan"}"#
                .utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let info = try decoder.decode(LanConnectionInfo.self, from: data)
        XCTAssertEqual(info.protocol, LanConnectionInfo.currentProtocol)
        XCTAssertEqual(info.peerId, "peer-1")
        XCTAssertEqual(info.name, "desktop")
        XCTAssertEqual(info.libraryName, "照片库")
        XCTAssertEqual(info.peerPort, 27375)
        XCTAssertEqual(info.targetLibraryId, "library-lan")

        let baseURL = try XCTUnwrap(URL(string: "http://192.168.1.8:27375"))
        let profile = ConnectionProfile(
            kind: .lan, url: baseURL.absoluteString, accessKey: "hk_lan"
        ).resolving(with: info, at: baseURL)
        XCTAssertEqual(profile.name, "照片库")
        XCTAssertEqual(profile.url, baseURL.absoluteString)
        XCTAssertEqual(profile.accessKey, "hk_lan")
    }

    func testResolvingKeepsExistingProfileName() throws {
        let data = Data(
            #"{"protocol":3,"peer_id":"peer-1","name":"desktop","library_name":"照片库","peer_port":27375,"target_library_id":"library-lan"}"#
                .utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let info = try decoder.decode(LanConnectionInfo.self, from: data)
        let baseURL = try XCTUnwrap(URL(string: "http://192.168.1.8:27375"))
        let profile = ConnectionProfile(
            kind: .lan, name: "书房桌面", url: "http://192.168.1.8:27375", accessKey: "hk_lan"
        ).resolving(with: info, at: baseURL)
        XCTAssertEqual(profile.name, "书房桌面")
    }
}

nonisolated final class VideoContractTests: XCTestCase {
    func testDecodesVideoSkeletonAndMedia() throws {
        let data = Data(
            #"{"id":"item-1","path":"clips/movie.mov","resource_kind":"video","width":1920,"height":1080,"star":0,"size":123456,"media":{"status":"ready","duration_ms":61500,"mime_type":"video/quicktime","video_codec":"h264","audio_codec":"aac","has_audio":true}}"#
                .utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let item = try decoder.decode(SkeletonItem.self, from: data)
        XCTAssertEqual(item.resourceKind, .video)
        XCTAssertEqual(item.media?.status, .ready)
        XCTAssertEqual(item.media?.durationMs, 61_500)
        XCTAssertEqual(item.media?.mimeType, "video/quicktime")
        XCTAssertEqual(item.media?.videoCodec, "h264")
        XCTAssertEqual(item.media?.audioCodec, "aac")
        XCTAssertEqual(item.media?.hasAudio, true)
    }

    func testNonVideoSkeletonOmitsMedia() throws {
        let data = Data(
            #"{"id":"item-2","path":"photos/a.jpg","resource_kind":"image","width":100,"height":80,"star":2,"size":1024}"#
                .utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let item = try decoder.decode(SkeletonItem.self, from: data)
        XCTAssertEqual(item.resourceKind, .image)
        XCTAssertNil(item.media)
    }

    func testPlaybackRequestUsesItemIDAndPath() throws {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let data = try encoder.encode(PlaybackRequest(id: "item-1", path: "clips/movie.mov"))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(object["id"] as? String, "item-1")
        XCTAssertEqual(object["path"] as? String, "clips/movie.mov")
    }

    func testResolvesRelativePlaybackURLAndTicket() throws {
        let data = Data(
            #"{"url":"item/file?id=item-1&path=clips%2Fmovie.mov&playback=ticket-123&unlock=unlock-token","expires_at":1800000000000}"#
                .utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(PlaybackResponse.self, from: data)
        let session = try APIClient.playbackSession(
            from: response, baseURL: try XCTUnwrap(URL(string: "http://192.168.1.8:27375")))
        XCTAssertEqual(session.ticket, "ticket-123")
        XCTAssertEqual(session.expiresAt, 1_800_000_000_000)
        XCTAssertEqual(session.url.host, "192.168.1.8")
        XCTAssertEqual(session.url.path, "/api/v1/item/file")
        XCTAssertEqual(session.url.query?.contains("access-key"), false)
        let query = URLComponents(url: session.url, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query?.first(where: { $0.name == "path" })?.value, "clips/movie.mov")
        XCTAssertEqual(query?.first(where: { $0.name == "unlock" })?.value, "unlock-token")
    }

    func testRejectsRemoteOrTicketlessPlaybackURL() throws {
        let baseURL = try XCTUnwrap(URL(string: "http://192.168.1.8:27375"))
        XCTAssertThrowsError(
            try APIClient.playbackSession(
                from: PlaybackResponse(
                    url: "http://example.com/api/v1/item/file?playback=ticket", expiresAt: 1),
                baseURL: baseURL))
        XCTAssertThrowsError(
            try APIClient.playbackSession(
                from: PlaybackResponse(url: "/api/v1/item/file?id=item-1", expiresAt: 1),
                baseURL: baseURL))
        XCTAssertThrowsError(
            try APIClient.playbackSession(
                from: PlaybackResponse(
                    url: "/proxy/api/v1/item/file?playback=ticket", expiresAt: 1),
                baseURL: baseURL))
    }

    func testFormatsVideoDuration() {
        XCTAssertEqual(Format.duration(milliseconds: 0), "0:00")
        XCTAssertEqual(Format.duration(milliseconds: 59_499), "0:59")
        XCTAssertEqual(Format.duration(milliseconds: 59_500), "1:00")
        XCTAssertEqual(Format.duration(milliseconds: 3_661_000), "1:01:01")
        XCTAssertNil(Format.duration(milliseconds: -1))
    }

    func testShareStagingMovesDownloadedFileWithoutRewritingIt() throws {
        let manager = FileManager.default
        let directory = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: directory) }
        let source = directory.appendingPathComponent("download.tmp")
        let payload = Data([0, 1, 2, 3, 4])
        try payload.write(to: source)

        let shared = try MediaExporter.stageForShare(source, name: "folder/movie.mov")
        defer { try? manager.removeItem(at: shared.deletingLastPathComponent()) }
        XCTAssertFalse(manager.fileExists(atPath: source.path))
        XCTAssertEqual(shared.lastPathComponent, "movie.mov")
        XCTAssertEqual(try Data(contentsOf: shared), payload)
    }
}
