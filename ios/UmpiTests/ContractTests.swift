import Foundation
import XCTest
@testable import Umpi

/// The wire contract with the coordinator's device API. `tests/device-contract.test.ts` records what the real
/// coordinator answers on each GET route the app reads, in `tests/fixtures/device-contract/`; these tests decode each
/// file with the type the app decodes that route with. A field the coordinator renames or removes fails here, and a
/// change to the coordinator's answer fails the TypeScript test until the files are updated (`npm run contract:update`).
@MainActor
final class ContractTests: XCTestCase {
    /// Read from the source tree, so the files are not copied into the test bundle.
    private static let fixtures = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("tests/fixtures/device-contract", isDirectory: true)

    private func fixture(_ name: String) throws -> Data {
        let url = Self.fixtures.appendingPathComponent("\(name).json")
        guard FileManager.default.fileExists(atPath: url.path) else {
            XCTFail("Missing \(url.path); run npm run contract:update")
            throw CocoaError(.fileNoSuchFile)
        }
        return try Data(contentsOf: url)
    }
    private func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        do { return try JSONDecoder().decode(type, from: try fixture(name)) }
        catch let error as DecodingError {
            XCTFail("\(name).json does not decode as \(T.self): \(error)")
            throw error
        }
    }

    func testStateDecodesAsTheSnapshotAndTheUnchangedAnswer() throws {
        guard case .snapshot(let snapshot, let same, let stamp) = try StateRead(data: try fixture("state"), held: nil) else { return XCTFail("a full state read is a snapshot") }
        XCTAssertFalse(same)
        XCTAssertEqual(snapshot.protocolVersion, 1)
        XCTAssertEqual(snapshot.device.id, "phone-contract")
        XCTAssertFalse(snapshot.device.revoked)
        XCTAssertEqual(snapshot.workflows.first?.values["note"], .string("Back beds first"))
        XCTAssertEqual(snapshot.actions.first?.capability, "notification.schedule")
        XCTAssertEqual(snapshot.jobs.first?.status, "pending_approval")
        XCTAssertEqual(snapshot.reminders.first?.dueAt, "2030-04-08T17:00:00.000Z")
        XCTAssertEqual(snapshot.choices.first?.options, ["Straw", "Wood chips"])
        XCTAssertEqual(snapshot.operations.count, 2)
        XCTAssertNotNil(stamp, "the widget stamp comes in extra.widget")

        guard case .unchanged(let revision) = try StateRead(data: try fixture("state-unchanged"), held: snapshot) else { return XCTFail("a current revision answers unchanged") }
        XCTAssertEqual(revision, snapshot.revision)
    }

    func testChatPageDecodesWithButtonsMediaAndUIBlocks() throws {
        let page = try decode(ChatPage.self, "chat")
        XCTAssertEqual(page.latest, page.entries.last?.seq)
        XCTAssertFalse(page.more)
        XCTAssertNotNil(page.entries.first?.date)
        let voice = try XCTUnwrap(page.entries.first { $0.kind == "voice" })
        XCTAssertEqual(voice.media?.seconds, 4)
        XCTAssertEqual(voice.mediaKind, "voice")
        let reply = try XCTUnwrap(page.entries.first { $0.ui != nil })
        XCTAssertEqual(reply.id, ChatEntry.answerID(try XCTUnwrap(reply.operationId)))
        guard case .object(let card) = reply.ui?.first else { return XCTFail("a UI block is an object") }
        XCTAssertEqual(card["type"], .string("card"))
        let review = try XCTUnwrap(page.entries.first { $0.id == "umpi:memory:review:review-garden" })
        XCTAssertEqual(review.buttons?.first?.map(\.label), ["Approve", "Reject"])
    }

    func testSettingsAndSpeechWordsDecode() throws {
        let settings = try decode(SettingsView.ChatSettings.self, "chat-settings")
        XCTAssertEqual(settings.notify, "app")
        XCTAssertEqual(settings.version, 2)
        let words = try decode(SpeechWords.List.self, "speech-words")
        XCTAssertEqual(words.words, ["Kohlrabi", "Hügelkultur"])
        XCTAssertEqual(words.version, 2)
    }

    func testTodayAndWidgetDecode() throws {
        let note = try decode(TodayView.DayNote.self, "today")
        XCTAssertEqual(note.day, "2030-04-08")
        XCTAssertTrue(note.text?.contains("- [ ] Water the tomato seedlings") == true)
        XCTAssertFalse(note.revision.isEmpty)
        let widget = try decode(WidgetContent.self, "widget")
        XCTAssertEqual(widget.source, "umpi")
        XCTAssertEqual(widget.items.first?.detail, "Before 18:00")
        XCTAssertEqual(widget.note, "Garden day")
        XCTAssertEqual(widget.actions, ["voice", "today", "work"])
    }

    func testT3MachinesThreadsAndRequestsDecode() throws {
        let machines = try decode(T3CodeModel.List.self, "t3").machines
        XCTAssertEqual(machines.map(\.id), ["cloud-bench", "cloud-shed"])
        XCTAssertTrue(machines[0].cloud && machines[0].connected)
        XCTAssertEqual(machines[1].asleep, true)

        let overview = try decode(T3CodeModel.List.self, "t3-threads").machines
        let beds = try XCTUnwrap(overview.first?.threads?.first)
        XCTAssertEqual(beds.status, "waiting")
        XCTAssertEqual(beds.project, "garden-planner")
        XCTAssertEqual(beds.pullRequests, 1)
        XCTAssertNotNil(beds.updated)
        XCTAssertEqual(overview.first?.threads?.last?.subagent, true)
        XCTAssertEqual(overview.last?.threads?.first?.threadId, "thread-pots")

        let read = try decode(T3ThreadRead.self, "t3-thread")
        XCTAssertEqual(read.thread?.threadId, "thread-beds")
        XCTAssertEqual(read.messages.map(\.fromOwner), [true, false])
        XCTAssertEqual(read.messages.last?.truncated, true)
        XCTAssertEqual(read.nextPosition, 2)

        let questions = try decode(T3CodeModel.Questions.self, "t3-questions").requests
        XCTAssertEqual(questions.first?.questions.first?.options.first?.value, "90")
        XCTAssertEqual(questions.first?.questions.first?.allowCustomAnswer, true)

        let request = try XCTUnwrap(try decode(T3CodeModel.Requests.self, "t3-requests").requests.first)
        XCTAssertTrue(request.pending)
        XCTAssertEqual(request.headline, "Message “Add raised bed layout”")
        XCTAssertEqual(request.quoted, "Use 90 cm beds.")
        XCTAssertNotNil(request.expires)
        XCTAssertEqual(request.machineId, "cloud-bench")
        let bench = T3Machine(id: "cloud-bench", label: "Bench", host: "", status: "connected", addedAt: "")
        let namesake = T3Machine(id: "laptop", label: "Bench", host: "", status: "connected", addedAt: "")
        XCTAssertTrue(request.runs(on: bench))
        XCTAssertFalse(request.runs(on: namesake), "a machine with the same name is another machine")
        var older = request
        older.machineId = nil
        XCTAssertTrue(older.runs(on: namesake), "a request without a machine ID is matched by name")
    }

    func testMemoryReviewsDecode() throws {
        let review = try XCTUnwrap(try decode(MemoryReviewModel.List.self, "memory-reviews").reviews.first)
        XCTAssertTrue(review.pending)
        XCTAssertEqual(review.topic, "Garden")
        XCTAssertEqual(review.changes?.map(\.op), ["remove", "add"])
        XCTAssertEqual(review.entry, "umpi:memory:review:\(review.id)")
    }

    /// The chat socket's reply frames, as the chat and voice mode read them.
    func testSocketReplyFramesDecode() throws {
        let data = try fixture("socket-reply")
        let frames = try JSONDecoder().decode([LiveReplies.Frame].self, from: data)
        XCTAssertEqual(frames.map(\.type), ["reply", "reply", "reply"])
        XCTAssertEqual(frames[0].text, "Checking the beds.")
        XCTAssertEqual(frames[1].working, "calendar_events")
        XCTAssertEqual(frames[2].done, true)
        let voice = try JSONDecoder().decode([VoiceConversation.Frame].self, from: data)
        XCTAssertEqual(voice.map(\.operationId), Array(repeating: "message:telegram:app:contract", count: 3))
        XCTAssertEqual(voice[0].part, 0)
    }
}
