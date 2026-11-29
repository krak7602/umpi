import Foundation

/// What the home-screen widgets show, shared from the app to the widget extension through the App Group.
struct WidgetContent: Codable, Equatable, Sendable {
    struct Item: Codable, Equatable, Sendable, Identifiable {
        var title: String
        var detail: String?
        var symbol: String?
        var link: String?
        /// Every field, kept apart: "a" + "bc" and "ab" + "c" differ. Two identical items still share it, so the widget
        /// draws its lists by position.
        var id: String { [title, detail ?? "", symbol ?? "", link ?? ""].joined(separator: "\u{1F}") }
    }

    var items: [Item]
    var source: String
    var updatedAt: String
    var note: String?
    /// The widget's buttons, in order; see `WidgetAction`.
    var actions: [String]?

    static let key = "umpi.widget"
    static var defaults: UserDefaults? {
        (Bundle.main.object(forInfoDictionaryKey: "UmpiAppGroup") as? String).flatMap(UserDefaults.init(suiteName:))
    }
    static func load() -> WidgetContent? {
        guard let data = defaults?.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(WidgetContent.self, from: data)
    }
    func save() { if let data = try? JSONEncoder().encode(self) { WidgetContent.defaults?.set(data, forKey: WidgetContent.key) } }
    /// Removes the shared copy, when the app is disconnected.
    static func clear() { defaults?.removeObject(forKey: key) }

    /// The app's front page, where a tap opens when its link cannot be a URL.
    static let home: URL = {
        var parts = URLComponents()
        parts.scheme = "umpi"
        parts.host = "today"
        return parts.url ?? URL(fileURLWithPath: "/")
    }()

    /// Where a tap opens the app. A link the coordinator wrote that is no valid URL opens Today.
    static func url(_ link: String?) -> URL {
        guard let link, !link.isEmpty else { return home }
        return URL(string: "umpi://\(link)") ?? home
    }
}

/// A widget button: what it shows and the link it opens.
struct WidgetAction: Identifiable, Hashable, Sendable {
    let id: String
    let label: String
    let symbol: String
    var url: URL { URL(string: "umpi://\(id)") ?? WidgetContent.home }

    static let all: [WidgetAction] = [
        // Opens voice mode; the id stays "voice" so chosen buttons keep working.
        .init(id: "voice", label: "Talk", symbol: "waveform"),
        .init(id: "today", label: "Today", symbol: "sun.max.fill"),
        .init(id: "chat", label: "Chat", symbol: "bubble.left.and.bubble.right.fill"),
        .init(id: "work", label: "Work", symbol: "tray.full.fill"),
        .init(id: "remind", label: "Remind me", symbol: "bell.badge.fill"),
    ]
    static let defaults = ["voice", "today", "chat", "work"]
    static func list(_ ids: [String]?) -> [WidgetAction] {
        (ids ?? defaults).map { $0 == "idea" || $0 == "talk" ? "voice" : $0 }.compactMap { id in all.first { $0.id == id } }
    }
}
