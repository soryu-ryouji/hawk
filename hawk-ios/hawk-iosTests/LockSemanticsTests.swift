import XCTest

@testable import hawk_ios

nonisolated final class UnlockTicketStoreTests: XCTestCase {
    func testSingleGlobalTicketReplacesAndClears() {
        let store = UnlockTicketStore()
        XCTAssertNil(store.headerValue())
        XCTAssertFalse(store.hasTicket)

        store.replace("first-token")
        XCTAssertEqual(store.headerValue(), "first-token")
        XCTAssertTrue(store.hasTicket)

        store.replace("second-token")
        XCTAssertEqual(store.headerValue(), "second-token")

        store.clear()
        XCTAssertNil(store.headerValue())
        XCTAssertFalse(store.hasTicket)
    }

    func testAPIClientAttachesTheSameGlobalTicketToMediaAndEvents() throws {
        let store = UnlockTicketStore()
        let api = APIClient(
            baseURL: try XCTUnwrap(URL(string: "http://127.0.0.1:32123")),
            credentials: SessionCredentials(token: "access-key"),
            tickets: store)

        store.replace("global-token")
        let media = try XCTUnwrap(api.thumbnailURL(id: "item-1"))
        let mediaQuery = URLComponents(url: media, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(mediaQuery?.first(where: { $0.name == "unlock" })?.value, "global-token")
        let eventURL = try XCTUnwrap(api.eventRequest()?.url)
        let eventQuery = URLComponents(url: eventURL, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(eventQuery?.first(where: { $0.name == "unlock" })?.value, "global-token")

        store.clear()
        let lockedMedia = try XCTUnwrap(api.thumbnailURL(id: "item-1"))
        XCTAssertEqual(lockedMedia.query?.contains("unlock="), false)
        XCTAssertEqual(api.eventRequest()?.url?.query, "unlock=")
    }
}

nonisolated final class LibraryContextLockTests: XCTestCase {
    @MainActor
    private func makeContext(role: String = "admin") throws -> (LibraryContext, UnlockTicketStore) {
        let tickets = UnlockTicketStore()
        let baseURL = try XCTUnwrap(URL(string: "http://127.0.0.1:32123"))
        let api = APIClient(
            baseURL: baseURL,
            credentials: SessionCredentials(token: "access-key"),
            tickets: tickets)
        let profile = ConnectionProfile(
            kind: .lan, url: baseURL.absoluteString, accessKey: "access-key")
        let info = AppInfo(
            version: "1.0.0", platform: nil, execPath: nil, role: role, channel: "stable",
            hasLibrary: true, lan: nil)
        let context = LibraryContext(
            api: api,
            profile: profile,
            info: info,
            locks: LockSnapshot(
                folders: ["private", "private/nested"], categories: ["secret"], tags: ["hidden"]))
        return (context, tickets)
    }

    @MainActor
    func testGlobalTicketUnlocksEveryLock() async throws {
        let (context, tickets) = try makeContext()

        XCTAssertTrue(context.isLocked(.folder("private/nested")))
        XCTAssertFalse(context.isUnlocked(.folder("private/nested")))
        XCTAssertFalse(context.isUnlocked(folder: "private/nested"))
        XCTAssertFalse(context.isUnlocked(category: "secret"))
        XCTAssertFalse(context.isUnlocked(tag: "hidden"))

        tickets.replace("global-token")

        XCTAssertTrue(context.isUnlocked(.folder("private")))
        XCTAssertTrue(context.isUnlocked(.folder("private/nested")))
        XCTAssertTrue(context.isUnlocked(folder: "private/nested"))
        XCTAssertTrue(context.isUnlocked(.category("secret")))
        XCTAssertTrue(context.isUnlocked(category: "secret"))
        XCTAssertTrue(context.isUnlocked(.tag("hidden")))
        XCTAssertTrue(context.isUnlocked(tag: "hidden"))
        XCTAssertFalse(context.isUnlocked(.folder("public")))
        XCTAssertFalse(context.isUnlocked(.category("other")))
        XCTAssertFalse(context.isUnlocked(.tag("other")))
        XCTAssertFalse(context.isUnlocked(.all))
    }

    @MainActor
    func testImportPermissionIsSeparateFromEditing() async throws {
        let (viewer, _) = try makeContext(role: "viewer")
        XCTAssertFalse(viewer.allowsImport(into: .all))
        let (importer, _) = try makeContext(role: "importer")
        XCTAssertTrue(importer.allowsImport(into: .all))
        XCTAssertFalse(importer.canWrite)
        let (editor, _) = try makeContext(role: "editor")
        XCTAssertTrue(editor.allowsImport(into: .root))
    }

    @MainActor
    func testImportRespectsLockedAncestorsAndTrash() async throws {
        let (context, tickets) = try makeContext()
        XCTAssertTrue(context.allowsImport(into: .all))
        XCTAssertFalse(context.allowsImport(into: .trash))
        XCTAssertFalse(context.allowsImport(into: .folder("private/child")))
        XCTAssertFalse(context.allowsImport(into: .category("secret")))
        XCTAssertFalse(context.allowsImport(into: .tag("hidden")))
        tickets.replace("global-token")
        XCTAssertTrue(context.allowsImport(into: .folder("private/child")))
        XCTAssertFalse(context.allowsImport(into: .trash))
        context.relock()
        XCTAssertFalse(context.allowsImport(into: .folder("private/child")))
    }

    @MainActor
    func testRelockClearsTicketForEveryLock() async throws {
        let (context, tickets) = try makeContext()
        tickets.replace("global-token")

        context.relock()

        XCTAssertNil(tickets.headerValue())
        XCTAssertFalse(context.isUnlocked(.folder("private")))
        XCTAssertFalse(context.isUnlocked(folder: "private/nested"))
        XCTAssertFalse(context.isUnlocked(category: "secret"))
        XCTAssertFalse(context.isUnlocked(tag: "hidden"))
    }
}
