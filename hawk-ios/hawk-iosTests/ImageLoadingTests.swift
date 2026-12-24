import XCTest

@testable import hawk_ios

nonisolated final class ThumbnailSizeTests: XCTestCase {
    func testGridUses512WhenCardPixelsFit() {
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 200, cardHeight: 150, scale: 2), .small)
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 170, cardHeight: 130, scale: 3), .small)
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 512, cardHeight: 128, scale: 1), .small)
    }

    func testGridUses1024WhenCardPixelsExceed512() {
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 200, cardHeight: 150, scale: 3), .large)
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 513, cardHeight: 128, scale: 1), .large)
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 300, cardHeight: 400, scale: 2), .large)
    }

    func testGridTreatsNonPositiveScaleAsOne() {
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 400, cardHeight: 320, scale: 0), .small)
        XCTAssertEqual(ThumbnailSize.forGrid(cardWidth: 600, cardHeight: 320, scale: 0), .large)
    }

    func testThumbnailSizesAreTheSupportedServerValues() {
        XCTAssertEqual(ThumbnailSize.small.rawValue, 512)
        XCTAssertEqual(ThumbnailSize.large.rawValue, 1024)
    }
}

nonisolated final class ThumbnailURLTests: XCTestCase {
    private func makeAPI(tickets: UnlockTicketStore = UnlockTicketStore()) throws -> APIClient {
        APIClient(
            baseURL: try XCTUnwrap(URL(string: "http://127.0.0.1:32123")),
            credentials: SessionCredentials(token: "access-key"),
            tickets: tickets)
    }

    func testThumbnailURLDefaultsTo1024AndCarriesRequestedSize() throws {
        let api = try makeAPI()
        let large = try XCTUnwrap(api.thumbnailURL(id: "item-1"))
        let largeQuery = URLComponents(url: large, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(large.path, "/api/v1/item/thumbnail")
        XCTAssertEqual(largeQuery?.first(where: { $0.name == "size" })?.value, "1024")
        XCTAssertEqual(largeQuery?.first(where: { $0.name == "id" })?.value, "item-1")

        let small = try XCTUnwrap(api.thumbnailURL(id: "item-1", size: .small))
        let smallQuery = URLComponents(url: small, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(smallQuery?.first(where: { $0.name == "size" })?.value, "512")
        XCTAssertEqual(smallQuery?.first(where: { $0.name == "id" })?.value, "item-1")
    }

    func testThumbnailURLKeepsUnlockTicketAndNeverLeaksCredential() throws {
        let tickets = UnlockTicketStore()
        tickets.replace("global-token")
        let api = try makeAPI(tickets: tickets)
        let url = try XCTUnwrap(api.thumbnailURL(id: "item-1", size: .small))
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query?.first(where: { $0.name == "unlock" })?.value, "global-token")
        XCTAssertEqual(url.query?.contains("access-key"), false)
    }
}

nonisolated final class ImageCacheKeyTests: XCTestCase {
    private func url(id: String, size: Int = 1024) throws -> URL {
        try XCTUnwrap(
            URL(string: "http://127.0.0.1:27375/api/v1/item/thumbnail?id=\(id)&size=\(size)"))
    }

    func testCacheKeyIsolatesCredentialURLSizeAndMediaRevision() throws {
        let baseURL = try url(id: "item-1")
        let otherURL = try url(id: "item-2")
        let base = ImageStore.cacheKey(
            for: baseURL, maxPixelSize: 1024, mediaRevision: 0, sessionToken: "key-a")
        XCTAssertEqual(
            base,
            ImageStore.cacheKey(
                for: baseURL, maxPixelSize: 1024, mediaRevision: 0, sessionToken: "key-a"))
        XCTAssertNotEqual(
            base,
            ImageStore.cacheKey(
                for: baseURL, maxPixelSize: 1024, mediaRevision: 0, sessionToken: "key-b"))
        XCTAssertNotEqual(
            base,
            ImageStore.cacheKey(
                for: otherURL, maxPixelSize: 1024, mediaRevision: 0, sessionToken: "key-a"))
        XCTAssertNotEqual(
            base,
            ImageStore.cacheKey(
                for: baseURL, maxPixelSize: 512, mediaRevision: 0, sessionToken: "key-a"))
        XCTAssertNotEqual(
            base,
            ImageStore.cacheKey(
                for: baseURL, maxPixelSize: 1024, mediaRevision: 1, sessionToken: "key-a"))
        XCTAssertFalse(base.contains("key-a"))
    }

    func testCacheKeySeparatesPublicAndAuthenticatedNamespaces() throws {
        let mediaURL = try url(id: "item-1")
        let publicKey = ImageStore.cacheKey(
            for: mediaURL, maxPixelSize: 1024, mediaRevision: 0, sessionToken: "")
        XCTAssertTrue(publicKey.hasPrefix("public#"))
        XCTAssertFalse(publicKey.contains("item-2"))
    }
}

nonisolated final class InFlightSubscribersTests: XCTestCase {
    func testOnlyLastSubscriberUnsubscribeRequestsCancellation() {
        var subscribers = InFlightSubscribers()
        let first = subscribers.subscribe()
        let second = subscribers.subscribe()
        XCTAssertEqual(subscribers.count, 2)
        XCTAssertTrue(subscribers.contains(first))
        XCTAssertTrue(subscribers.contains(second))
        XCTAssertFalse(subscribers.unsubscribe(first))
        XCTAssertFalse(subscribers.contains(first))
        XCTAssertEqual(subscribers.count, 1)
        XCTAssertTrue(subscribers.unsubscribe(second))
        XCTAssertFalse(subscribers.contains(second))
        XCTAssertEqual(subscribers.count, 0)
    }

    func testDuplicateOrUnknownUnsubscribeDoesNotTriggerCancellation() {
        var subscribers = InFlightSubscribers()
        let token = subscribers.subscribe()
        XCTAssertFalse(subscribers.unsubscribe(UUID()))
        XCTAssertTrue(subscribers.unsubscribe(token))
        XCTAssertFalse(subscribers.unsubscribe(token))
    }

    func testNewSubscriberAfterDrainStartsFreshCount() {
        var subscribers = InFlightSubscribers()
        let first = subscribers.subscribe()
        XCTAssertTrue(subscribers.unsubscribe(first))
        let second = subscribers.subscribe()
        XCTAssertEqual(subscribers.count, 1)
        XCTAssertTrue(subscribers.unsubscribe(second))
    }
}

nonisolated final class ImageRetryPolicyTests: XCTestCase {
    private func error(status: Int, code: String = "TEST") -> APIError {
        APIError(code: code, message: "failed", status: status)
    }

    func testThumbnail404IsRetriedButOriginal404IsNot() {
        XCTAssertTrue(ImageStore.shouldRetry(error(status: 404), maxPixelSize: 512))
        XCTAssertTrue(ImageStore.shouldRetry(error(status: 404), maxPixelSize: 1024))
        XCTAssertFalse(ImageStore.shouldRetry(error(status: 404), maxPixelSize: 1025))
        XCTAssertFalse(ImageStore.shouldRetry(error(status: 404), maxPixelSize: 4096))
    }

    func testTransientFailuresRetryForBothThumbnailAndOriginal() {
        for status in [0, 408, 429, 500, 503] {
            XCTAssertTrue(
                ImageStore.shouldRetry(error(status: status), maxPixelSize: 1024),
                "thumbnail status \(status)")
            XCTAssertTrue(
                ImageStore.shouldRetry(error(status: status), maxPixelSize: 4096),
                "original status \(status)")
        }
    }

    func testPermanentFailuresDoNotRetryForEitherSize() {
        for status in [400, 401, 403] {
            XCTAssertFalse(
                ImageStore.shouldRetry(error(status: status), maxPixelSize: 1024),
                "thumbnail status \(status)")
            XCTAssertFalse(
                ImageStore.shouldRetry(error(status: status), maxPixelSize: 4096),
                "original status \(status)")
        }
    }
}
