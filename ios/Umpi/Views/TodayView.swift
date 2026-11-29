import SwiftUI

/// The day's note from the owner's vault, the one Umpi prepares each morning, shown like a note. Ticking a checkbox
/// changes only that line in the note; if the line changed elsewhere meanwhile, the latest note is shown instead.
struct TodayView: View {
    @Environment(CompanionStore.self) private var store
    @State private var day = TodayView.today()
    @State private var note: DayNote?
    @State private var loading = false
    @State private var problem: String?
    @State private var notice: String?
    /// The note's text without its frontmatter, worked out once for each text, not at each drawing.
    @State private var shown = ShownNote()

    @MainActor private final class ShownNote {
        private var source: String?
        private var body: (text: String, offset: Int) = ("", 0)
        func body(of text: String) -> (text: String, offset: Int) {
            if text != source { source = text; body = TodayView.withoutFrontmatter(text) }
            return body
        }
    }

    struct DayNote: Codable, Equatable { var day: String; var text: String?; var revision: String }
    struct TaskResult: Decodable { var status: String; var text: String?; var revision: String }

    var body: some View {
        ScrollView {
            content
                #if os(macOS)
                // The note reads like a document: a readable column, centred, with room around it.
                .padding(.horizontal, 32).padding(.top, 20).padding(.bottom, 32)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
                #else
                .padding(.horizontal, 20).padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                #endif
        }
        .softScrollEdges()
        .refreshable { await load() }
        #if os(macOS)
        .navigationTitle(day == TodayView.today() ? "Today" : dateText)
        .navigationSubtitle(day == TodayView.today() ? dateText : "")
        .toolbar {
            ToolbarItem(placement: .navigation) {
                ControlGroup {
                    Button { shift(-1) } label: { Label("Previous day", systemImage: "chevron.left") }.help("Previous day")
                    Button { shift(1) } label: { Label("Next day", systemImage: "chevron.right") }.help("Next day")
                }
                .controlGroupStyle(.navigation)
            }
            ToolbarItem(placement: .primaryAction) {
                Button("Today") { day = TodayView.today() }
                    .disabled(day == TodayView.today())
                    .help("Go to today's note")
            }
        }
        #else
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarLeading) {
                Button { shift(-1) } label: { Image(systemName: "chevron.left") }.accessibilityLabel("Previous day")
                Button { shift(1) } label: { Image(systemName: "chevron.right") }.accessibilityLabel("Next day")
            }
            if day != TodayView.today() {
                ToolbarItem(placement: .topBarTrailing) { Button("Today") { day = TodayView.today() } }
            }
        }
        #endif
        .overlay(alignment: .top) {
            if let notice {
                Text(notice).font(.footnote).padding(.horizontal, 12).padding(.vertical, 8).background(.thinMaterial, in: Capsule()).padding(.top, 4)
                    .task(id: notice) { try? await Task.sleep(for: .seconds(4)); self.notice = nil }
            }
        }
        .task(id: day) { await load() }
    }

    @ViewBuilder private var content: some View {
        if let note, let text = note.text {
            let body = shown.body(of: text)
            MarkdownView(body.text)
                .environment(\.markdownTaskToggle) { line, checked in
                    Task { await setTask(sourceLine: line - 1 + body.offset, checked: checked, in: text) }
                }
                .textSelection(.enabled)
        } else if let problem {
            ContentUnavailableView("Notes aren't available", systemImage: "exclamationmark.triangle", description: Text(problem))
                .padding(.top, 80)
        } else if note != nil {
            ContentUnavailableView("No note for this day", systemImage: "doc.text",
                description: Text("Umpi prepares the day's note each morning when daily planning is on. Notes you write in Obsidian show here too."))
                .padding(.top, 80)
        } else {
            ProgressView().frame(maxWidth: .infinity).padding(.top, 120)
        }
    }

    /// The shown day, such as "Thursday, 5 Nov".
    private var dateText: String {
        TodayView.date(day)?.formatted(.dateTime.weekday(.wide).day().month(.abbreviated)) ?? day
    }

    private var title: String {
        guard let date = TodayView.date(day) else { return "Today" }
        if day == TodayView.today() { return "Today · " + date.formatted(.dateTime.weekday(.wide).day().month(.abbreviated)) }
        return date.formatted(.dateTime.weekday(.wide).day().month(.abbreviated))
    }

    /// Shows the last copy of the day's note at once, then refreshes it; a failed refresh keeps the copy on screen.
    /// A copy is read, and a note's Markdown parsed, off the main actor before the note shows.
    private func load() async {
        let day = day
        if note?.day != day {
            let copy = await TodayView.prepared { TodayView.cached(day) }
            guard day == self.day else { return }
            note = copy
        }
        guard let transport = store.chatTransport, !loading else { return }
        loading = true; defer { loading = false }
        do {
            let data = try await transport.send(path: "/api/device/today?day=\(day)", method: "GET", body: nil)
            let fresh = try JSONDecoder().decode(DayNote.self, from: data)
            if fresh.day == self.day, fresh != note {
                _ = await TodayView.prepared { fresh }
                if fresh.day == self.day { note = fresh; TodayView.cache(fresh) }
            }
            if problem != nil { problem = nil }
        } catch {
            if note == nil { problem = (error as? LocalizedError)?.errorDescription ?? "The note could not be loaded." }
            else { notice = "Showing the last copy; it could not be refreshed." }
        }
    }

    /// The note that `read` gives, with its Markdown parsed, both off the main actor.
    nonisolated private static func prepared(_ read: @escaping @Sendable () -> DayNote?) async -> DayNote? {
        await Task.detached(priority: .userInitiated) {
            let note = read()
            if let text = note?.text { _ = MarkdownCache.document(withoutFrontmatter(text).text) }
            return note
        }.value
    }

    /// The last copy of each day's note, kept on the phone (excluded from backup) for the next time Today opens.
    nonisolated private static var cacheDirectory: URL? {
        try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("Today", isDirectory: true)
    }
    nonisolated static func cached(_ day: String) -> DayNote? {
        guard let url = cacheDirectory?.appendingPathComponent("\(day).json"), let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(DayNote.self, from: data)
    }
    nonisolated static func cache(_ note: DayNote) {
        guard let directory = cacheDirectory, let data = try? JSONEncoder().encode(note) else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? data.write(to: directory.appendingPathComponent("\(note.day).json"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Ticks the line optimistically; the server's answer is what stays.
    private func setTask(sourceLine: Int, checked: Bool, in text: String) async {
        var lines = text.components(separatedBy: "\n")
        guard let transport = store.chatTransport, lines.indices.contains(sourceLine) else { return }
        // The owner may move to another day while this is sent: the answer is for this day only.
        let targetDay = day
        let expected = lines[sourceLine]
        lines[sourceLine] = expected.replacingOccurrences(of: checked ? "[ ]" : "[x]", with: checked ? "[x]" : "[ ]", options: [.caseInsensitive], range: expected.range(of: checked ? "[ ]" : "[x]", options: .caseInsensitive))
        note?.text = lines.joined(separator: "\n")
        struct Body: Encodable { var day: String; var line: Int; var text: String; var checked: Bool }
        do {
            let data = try await transport.send(path: "/api/device/today/task", method: "POST",
                                                body: JSONEncoder().encode(Body(day: targetDay, line: sourceLine, text: expected, checked: checked)))
            let result = try JSONDecoder().decode(TaskResult.self, from: data)
            let saved = DayNote(day: targetDay, text: result.text, revision: result.revision)
            TodayView.cache(saved)
            guard day == targetDay else { return }
            note = saved
            if result.status == "conflict" { notice = "The note changed. Showing the latest." }
        } catch {
            guard day == targetDay else { return }
            notice = (error as? LocalizedError)?.errorDescription ?? "The note could not be changed."
            await load()
        }
    }

    private func shift(_ days: Int) {
        guard let date = TodayView.date(day), let next = Calendar.current.date(byAdding: .day, value: days, to: date) else { return }
        day = TodayView.key(next)
    }

    static func today() -> String { key(Date()) }
    static func key(_ date: Date) -> String {
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 2000, parts.month ?? 1, parts.day ?? 1)
    }
    static func date(_ key: String) -> Date? {
        let parts = key.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return Calendar.current.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }
    /// Obsidian frontmatter is metadata, not part of the note to read; `offset` maps lines back to the source.
    nonisolated static func withoutFrontmatter(_ text: String) -> (text: String, offset: Int) {
        let lines = text.components(separatedBy: "\n")
        guard lines.first?.trimmingCharacters(in: .whitespaces) == "---",
              let end = lines.dropFirst().firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "---" }) else { return (text, 0) }
        return (lines[(end + 1)...].joined(separator: "\n"), end + 1)
    }
}
