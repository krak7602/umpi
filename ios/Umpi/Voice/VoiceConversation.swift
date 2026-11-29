import AVFoundation
import Foundation
import Observation
#if canImport(UIKit)
import UIKit
#endif

/// Voice mode's spoken conversation with the same Umpi: hands-free turns, Umpi's reply read aloud as it is written,
/// and cutting in by talking. Every turn is an ordinary message in the shared chat.
@MainActor @Observable
final class VoiceConversation {
    enum Phase: Equatable {
        case starting, listening, hearing, thinking, working(String), speaking, paused
        case failed(String)
    }

    private(set) var phase = Phase.starting
    /// 0…1: the owner's voice while listening, Umpi's while speaking.
    /// 0…1: the owner's voice while listening, Umpi's while speaking. Not observed: the orb reads it every frame, so a
    /// level change (dozens a second) does not redraw the whole screen.
    @ObservationIgnored private(set) var level: Float = 0
    /// The owner's words while they talk; Umpi's sentence while it speaks.
    private(set) var caption = ""
    private(set) var captionIsOwner = true
    /// The current reply put something in the chat to be seen, such as a table or a link.
    private(set) var showsInChat = false
    var muted = false { didSet { audio.muted = muted } }

    private let audio = VoiceAudio()
    private let speaker: VoiceSpeaker
    private let settings = VoiceSettings.shared
    private weak var store: CompanionStore?
    private var socketTask: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private let session = URLSession(configuration: .ephemeral)

    /// The reply being spoken, by its operation.
    private var reply: Reply?
    /// Frames for an operation this phone has not heard back about yet.
    private var early: [String: [Frame]] = [:]
    /// What the owner said in the current turn.
    private var words = ""
    private var turn = 0
    private var finalWaiter: Task<Void, Never>?
    private var hearingWatch: Task<Void, Never>?
    /// Phonon-2 is writing out the turn: Apple's final words do not send it early.
    private var transcribing = false
    /// The ended turn's audio, until it is sent.
    private var turnAudio: TurnAudio?
    /// A turn that ended but was not sent yet when the owner carried on talking: the next turn continues it.
    private var carried: (words: String, audio: TurnAudio?)?
    /// Parts of the current turn that reached the recognizer's time limit, each carried into the next.
    private var limitParts = 0
    /// Sends a part that reached the time limit when the owner does not go on talking.
    private var carryWait: Task<Void, Never>?
    /// Long turns join up to this many parts (about four minutes), then go out.
    private static let maxLimitParts = 3
    /// The reply the owner just talked over, sent with the next message.
    private var interrupted: (id: String, heard: String)?
    private var started = false
    /// A message is on its way; talking over the wait for it cuts off its reply once its operation is known.
    private var sending = false
    private var cutWhileSending = false
    /// The last owner turn the recognizer gave final words for.
    private var finalTurn = 0
    /// Watches a reply that is expected, so voice mode does not wait for ever when its frames stop.
    private var replyWatch: Task<Void, Never>?
    /// Counts departures and returns: a departure still sending words when the owner came back does not stop voice mode.
    private var presence = 0

    private final class Reply {
        let id: String
        var part = 0
        var pendingText = ""
        var heard = ""
        var done = false
        var spokeAnything = false
        var loggedText = false
        var filter = SpokenFilter()
        var finished = false
        /// When a frame for this reply last arrived (or the reply was first expected).
        var lastFrame = Date()
        /// The voice socket closed since the last frame: frames may have been lost.
        var socketDropped = false
        /// The text that arrived to be spoken: all of it, and the current part's.
        var received = "", receivedPart = ""
        init(id: String) { self.id = id }
    }

    struct Frame: Decodable {
        var type: String
        var operationId: String?
        var part: Int?
        var text: String?
        var working: String?
        var done: Bool?
        var latest: Int?
    }

    init() {
        speaker = VoiceSpeaker(audio: audio)
        // One ordered stream each: a task per event could reach the main actor out of order, so "the turn ended" could
        // arrive before "the owner started talking" and leave voice mode hearing with the microphone already moved on.
        let (audioEvents, audioSink) = AsyncStream.makeStream(of: VoiceAudio.Event.self)
        let (speakerEvents, speakerSink) = AsyncStream.makeStream(of: VoiceSpeaker.Event.self)
        audio.onEvent = { audioSink.yield($0) }
        speaker.onEvent = { speakerSink.yield($0) }
        Task { [weak self] in for await event in audioEvents { self?.handle(event) } }
        Task { [weak self] in for await event in speakerEvents { self?.handle(event) } }
    }

    // MARK: Start and stop

    /// Voice mode is open somewhere: its models stay loaded.
    static var active = false

    func start(_ store: CompanionStore) async {
        // Already on, maybe still leaving: a departure that is sending words sees the owner is back and does not stop.
        guard !started else { presence += 1; return }
        started = true
        Self.active = true
        self.store = store
        // Opened from the widget or a control, the app may still be coming to the front; iOS refuses the microphone
        // until it is.
        #if os(iOS)
        for _ in 0..<30 where UIApplication.shared.applicationState != .active { try? await Task.sleep(for: .milliseconds(100)) }
        #endif
        if let problem = await VoiceAudio.permissions() { phase = .failed(problem); return }
        applySettings()
        // The speech words may have changed elsewhere (Umpi adds them when corrected); the saved copy is used until then.
        Task { await SpeechWords.shared.refresh(store) }
        do { try audio.start() } catch { phase = .failed("The microphone could not start: \(error.localizedDescription)"); return }
        socketTask = Task { await stayConnected() }
        listen()
    }

    func stop() {
        guard started else { return }
        started = false
        Self.active = false
        carried = nil
        limitParts = 0
        finalWaiter?.cancel(); finalWaiter = nil; transcribing = false
        hearingWatch?.cancel(); hearingWatch = nil
        carryWait?.cancel(); carryWait = nil
        replyWatch?.cancel(); replyWatch = nil
        turnAudio = nil
        words = ""
        interrupted = nil
        early.removeAll()
        socketTask?.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
        speaker.stop()
        audio.stop()
        // A reply still being written ends in the chat as usual.
        reply = nil
        phase = .paused
    }

    /// Told to Umpi with words the owner said just before leaving the app.
    static let leftNote = "The owner said this in the app's voice mode and left the app before hearing a reply. Handle it, and reply in writing for the chat; an idea, task, or anything with a time is filed as usual."

    /// The owner left the app. Words not yet sent (mid-sentence, or in the pause before sending) go through the chat's
    /// outbox, which keeps them on the phone until they are delivered, and Umpi answers in the chat. A message already
    /// sent is answered on the coordinator as usual.
    func leaving() async {
        guard started else { return }
        presence += 1
        let departure = presence
        if phase == .hearing || finalWaiter != nil || carried != nil {
            finalWaiter?.cancel(); finalWaiter = nil; transcribing = false; carryWait?.cancel()
            // Still taking the recognizer's words for this turn.
            phase = .hearing
            let turn = self.turn
            audio.endTurn()
            // The recognizer's final words, briefly; otherwise what it had heard so far.
            for _ in 0..<8 where finalTurn < turn { try? await Task.sleep(for: .milliseconds(100)) }
            let text = Self.join(carried?.words, words).trimmingCharacters(in: .whitespacesAndNewlines)
            carried = nil
            words = ""
            if text.count >= 2, let store {
                voiceLog("left the app mid-turn; sending what was heard through the outbox")
                await store.sendChat(text: text, voice: true, context: Self.leftNote, media: MediaInfo(kind: "voice"))
            }
        }
        // The owner came back while the words were being sent: voice mode goes on listening instead of stopping.
        guard departure == presence else {
            if started { audio.ensureRunning(); listen() }
            return
        }
        stop()
    }

    /// Pause and resume, from the button: nothing is heard while paused.
    func togglePause() {
        if phase == .paused { audio.ensureRunning(); listen() }
        else { stopReply(note: false); audio.mode = .off; phase = .paused; caption = "" }
    }

    /// The orb was tapped: send now while talking, or stop Umpi while it speaks.
    func tapped() {
        switch phase {
        case .hearing: finishTurn(audio: nil)   // The audio stays on the audio thread: the recognizer's words are sent.
        case .speaking, .thinking, .working: stopReply(note: true); listen()
        case .paused: togglePause()
        default: break
        }
    }

    func applySettings() {
        audio.pause = settings.pause
        audio.cutIn = settings.cutIn
        // The natural voice once its files are on the phone; until then the iOS voice, while they download.
        let kokoro = settings.kokoroVoice
        speaker.voice = .init(identifier: settings.voice?.identifier, rate: Float(settings.rate), pitch: VoiceSettings.cleanPitch(settings.pitch),
                              kokoro: KokoroVoice.downloaded ? kokoro : nil, kokoroSpeed: settings.kokoroSpeed)
        if kokoro != nil { Task { try? await KokoroVoice.shared.prepare(); if KokoroVoice.downloaded, settings.kokoroVoice == kokoro { speaker.voice.kokoro = kokoro } } }
        // Loaded in the background; until it is ready, turns use Apple's words.
        if settings.usesPhonon, PhononTranscriber.downloaded { Task { try? await PhononTranscriber.shared.prepare() } }
    }

    func returnedToApp() {
        guard started else { return }
        presence += 1
        audio.ensureRunning()
    }

    private func listen() {
        carried = nil
        limitParts = 0
        carryWait?.cancel()
        words = ""
        caption = ""
        audio.mode = .waiting
        phase = .listening
    }

    // MARK: Events

    private func handle(_ event: VoiceAudio.Event) {
        guard started else { return }
        switch event {
        case .level(let value):
            level = value
        case .started(let cutIn):
            let unsent = finalWaiter != nil
            if cutIn {
                // The owner talked over Umpi: stop it and remember what was heard.
                if reply == nil && sending { cutWhileSending = true }
                stopReply(note: true)
                #if os(iOS)
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                #endif
            }
            if unsent {
                // The turn ended but is not sent yet, and the owner carried on: one message, not two.
                carried = (Self.join(carried?.words, words), turnAudio)
                voiceLog("carried on talking before the turn was sent; joining the two")
            }
            finalWaiter?.cancel(); transcribing = false; carryWait?.cancel()
            words = ""
            caption = carried?.words ?? ""
            captionIsOwner = true
            showsInChat = false
            phase = .hearing
            watchHearing()
        case .words(let text, let final, let turn):
            guard phase == .hearing || phase == .thinking && finalWaiter != nil else { break }
            if !text.isEmpty { words = text; if phase == .hearing { caption = Self.join(carried?.words, text); captionIsOwner = true } }
            if final { finalTurn = turn }
            if final, self.turn == turn, finalWaiter != nil, !transcribing { finalWaiter?.cancel(); finalWaiter = nil; send() }
            self.turn = turn
        case .ended(let turn, let audio, let cut):
            self.turn = turn
            if cut, limitParts < Self.maxLimitParts { carryOn(audio: audio) } else { finishTurn(audio: audio) }
        case .maybeCutIn, .notCutIn:
            // Umpi keeps talking at full volume until words confirm the owner is cutting in.
            break
        case .failed(let message):
            phase = .failed(message)
        }
    }

    private func handle(_ event: VoiceSpeaker.Event) {
        guard started, let reply else { return }
        switch event {
        case .started(let sentence):
            phase = .speaking
            caption = sentence
            captionIsOwner = false
        case .heard(let sentence):
            reply.heard += (reply.heard.isEmpty ? "" : " ") + sentence
        case .idle:
            if reply.done { finishReply() }
        }
    }

    // MARK: The owner's turn

    /// A safety net: while voice mode shows the owner talking, the microphone must be taking their turn. If it is not
    /// (it moved on without saying so), the words so far are sent, or voice mode listens again, instead of waiting for ever.
    private func watchHearing() {
        hearingWatch?.cancel()
        hearingWatch = Task { [weak self] in
            var strikes = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard let self, !Task.isCancelled, self.started, self.phase == .hearing else { return }
                let mode = self.audio.mode
                strikes = mode == .listening || mode == .probing ? 0 : strikes + 1
                guard strikes >= 2 else { continue }
                voiceLog("hearing, but the microphone was \(mode); recovering")
                if self.words.trimmingCharacters(in: .whitespaces).count >= 2 || self.carried != nil { self.finishTurn(audio: nil) } else { self.listen() }
                return
            }
        }
    }

    /// The turn reached the recognizer's time limit while the owner was still talking. It is kept, and voice mode
    /// listens on: what follows joins it as one message, instead of a new one that starts mid-sentence and is written
    /// out without the words before it. When the owner does not go on, the part goes out on its own.
    private func carryOn(audio ended: TurnAudio?) {
        carried = Self.joined(carried, words: words, audio: ended)
        limitParts += 1
        voiceLog("turn reached the time limit mid-speech; listening on to join the rest (part \(limitParts))")
        words = ""
        caption = carried?.words ?? ""
        audio.mode = .waiting
        phase = .listening
        carryWait?.cancel()
        carryWait = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self, !Task.isCancelled, self.started, self.phase == .listening, self.carried != nil else { return }
            voiceLog("nothing more after the time limit; sending the part")
            self.finishTurn(audio: nil)
        }
    }

    /// A carried part with what followed it. Phonon-2 writes out both only when it has the audio of both; when nothing
    /// was said since, the carried audio covers it all.
    private static func joined(_ carried: (words: String, audio: TurnAudio?)?, words: String, audio ended: TurnAudio?) -> (words: String, audio: TurnAudio?) {
        guard let carried else { return (words, ended) }
        let nothingSince = words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && ended == nil
        let audio = nothingSince ? carried.audio : carried.audio != nil && ended != nil ? TurnAudio.joined(carried.audio, ended) : nil
        return (join(carried.words, words), audio)
    }

    /// The owner stopped talking. With Phonon-2 ready, its transcript of the turn's audio is sent (Apple's words if it
    /// fails or takes too long); otherwise the recognizer's final words, waited for briefly.
    private func finishTurn(audio ended: TurnAudio?) {
        carryWait?.cancel()
        limitParts = 0
        var turnAudio = ended
        if carried != nil {
            let whole = Self.joined(carried, words: words, audio: ended)
            words = whole.words
            turnAudio = whole.audio
            self.carried = nil
        }
        self.turnAudio = turnAudio
        audio.mode = .replying
        phase = .thinking
        caption = words
        finalWaiter?.cancel()
        transcribing = false
        if settings.usesPhonon, let turnAudio {
            transcribing = true
            finalWaiter = Task { [weak self] in
                // Long turns take longer to write out: about 1.3 s for a minute on an iPhone 13. A task group would wait
                // for a slow transcription to end even after the time is up; this does not wait for it.
                let text = await Self.transcribe(turnAudio, within: Self.phononLimit(turnAudio.seconds))
                guard let self, !Task.isCancelled else { return }
                self.transcribing = false
                self.finalWaiter = nil
                if let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { self.words = text; self.caption = text }
                else { voiceLog("phonon gave no words in time; sending the recognizer's words") }
                self.send()
            }
            return
        }
        finalWaiter = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(900))
            guard let self, !Task.isCancelled else { return }
            self.finalWaiter = nil
            self.send()
        }
    }

    /// How long Phonon-2 may take to write out a turn of `seconds` before the recognizer's words are sent instead.
    nonisolated static func phononLimit(_ seconds: Double) -> Double { 4 + seconds * 0.05 }

    /// Phonon-2's words for the turn, or nil when it gives none within `seconds`.
    nonisolated static func transcribe(_ audio: TurnAudio, within seconds: Double) async -> String? {
        await firstOf(seconds: seconds) { await PhononTranscriber.shared.transcribe(audio) } ?? nil
    }

    /// `work`'s result, or nil (outer) when it takes longer than `seconds`. Returns at the limit without waiting for it.
    nonisolated static func firstOf<T: Sendable>(seconds: Double, _ work: @escaping @Sendable () async -> T) async -> T? {
        await PhononTranscriber.firstOf(seconds: seconds, work)
    }

    #if DEBUG
    /// Sends `text` as if it had been heard, for checking the reply path where there is no speech recognition.
    func sendForTesting(_ text: String) {
        stopReply(note: true)
        words = text
        caption = text
        captionIsOwner = true
        audio.mode = .replying
        send()
    }
    #endif

    nonisolated static func join(_ first: String?, _ second: String) -> String {
        [first ?? "", second].map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func send() {
        turnAudio = nil
        let text = words.trimmingCharacters(in: .whitespacesAndNewlines)
        // Too short to be a request, such as a cough: listen again.
        guard text.count >= 2, let transport = store?.chatTransport else {
            voiceLog("nothing to send (\(text.count) characters heard); listening again")
            listen(); return
        }
        voiceLog("sending \(text.split(separator: " ").count) words")
        words = ""
        let cut = interrupted
        interrupted = nil
        phase = .thinking
        sending = true
        cutWhileSending = false
        // A few seconds from iOS to finish sending if the owner leaves the app right now.
        #if os(iOS)
        let background = BackgroundWork("voice message")
        #endif
        Task {
            #if os(iOS)
            defer { sending = false; background.end() }
            #else
            defer { sending = false }
            #endif
            struct Body: Encodable { var id: String; var text: String; var sentAt: String; var voice = true; var spoken = true; var interrupts: String?; var heard: String? }
            let body = Body(id: UUID().uuidString, text: text, sentAt: ISO8601DateFormatter().string(from: Date()), interrupts: cut?.id, heard: cut.map { String($0.heard.prefix(16_000)) })
            do {
                let data = try await transport.send(path: "/api/device/messages", method: "POST", body: JSONEncoder().encode(body))
                let operation = try JSONDecoder().decode(Operation.self, from: data)
                guard started else { return }
                if cutWhileSending { cutWhileSending = false; interrupted = (operation.id, ""); early.removeValue(forKey: operation.id); return }
                let reply = Reply(id: operation.id)
                self.reply = reply
                watch(reply)
                voiceLog("sent; waiting for the reply (\(early[operation.id]?.count ?? 0) speech frames already here)")
                for frame in early.removeValue(forKey: operation.id) ?? [] { apply(frame, to: reply) }
                early.removeAll()
            } catch {
                phase = .failed((error as? LocalizedError)?.errorDescription ?? "Umpi could not be reached.")
                try? await Task.sleep(for: .seconds(2))
                if started, case .failed = phase { listen() }
            }
        }
    }

    // MARK: Umpi's reply

    private func receive(_ frame: Frame) {
        guard frame.type == "speech", let id = frame.operationId else { return }
        if let reply, reply.id == id { apply(frame, to: reply) }
        else if reply == nil || reply?.finished == true { early[id, default: []].append(frame) }
    }

    private func apply(_ frame: Frame, to reply: Reply) {
        guard !reply.finished, !reply.done else { return }
        reply.lastFrame = Date()
        reply.socketDropped = false
        if let part = frame.part, part != reply.part {
            // A new message of the answer, such as after a tool: finish the last sentence first.
            flush(reply, all: true)
            reply.part = part
            reply.receivedPart = ""
        }
        if let text = frame.text {
            if !reply.loggedText { reply.loggedText = true; voiceLog("reply: first words arrived") }
            // What Umpi shows in the chat is not read aloud.
            let spoken = reply.filter.feed(text)
            reply.pendingText += spoken
            reply.received += spoken; reply.receivedPart += spoken
            if reply.filter.sawShown { showsInChat = true }
            flush(reply, all: false)
        }
        if let tool = frame.working, phase != .speaking { phase = .working(Self.describe(tool)) }
        if frame.done == true {
            voiceLog("reply: written in full (spoken so far: \(reply.spokeAnything))")
            reply.done = true
            reply.pendingText += reply.filter.feed("", end: true)
            flush(reply, all: true)
            // Nothing spoken because the reply was all for the chat (inside <chat>): it is not read aloud from the chat.
            if !reply.spokeAnything, reply.filter.sawShown { showsInChat = true; finishReply() }
            else if !reply.spokeAnything { Task { await speakFromChat(reply) } }
            else if !speaker.isBusy { finishReply() }
        }
    }

    /// Speaks every whole sentence written so far; `all` also speaks an unfinished one.
    private func flush(_ reply: Reply, all: Bool) {
        let (sentences, rest) = Self.sentences(reply.pendingText, all: all)
        reply.pendingText = rest
        for sentence in sentences {
            let spoken = Self.speakable(sentence)
            guard !spoken.isEmpty else { continue }
            reply.spokeAnything = true
            speaker.say(spoken)
        }
    }

    /// The relay could not watch this reply (or the coordinator restarted): read the finished reply from the chat.
    private func speakFromChat(_ reply: Reply) async {
        guard let transport = store?.chatTransport else { finishReply(); return }
        for _ in 0..<20 {
            if let data = try? await transport.send(path: "/api/device/chat?limit=10", method: "GET", body: nil),
               let page = try? JSONDecoder().decode(ChatPage.self, from: data),
               let entry = page.entries.first(where: { $0.id == "umpi:answer:\(reply.id)" }) {
                guard self.reply === reply, !reply.spokeAnything else { return }
                reply.pendingText = Self.spokenLead(entry.text)
                if reply.pendingText != entry.text.trimmingCharacters(in: .whitespacesAndNewlines) { showsInChat = true }
                flush(reply, all: true)
                if !reply.spokeAnything { finishReply() }
                return
            }
            try? await Task.sleep(for: .milliseconds(500))
        }
        if self.reply === reply { finishReply() }
    }

    // MARK: A reply whose frames stop

    /// A frame is expected at least this often while a reply is written; after it, the chat is read for the reply.
    nonisolated static let replyQuiet: TimeInterval = 15
    /// How often the chat is read for a reply whose frames stopped.
    nonisolated static let replyReadEvery: TimeInterval = 5
    /// With no frame and no chat entry for this long, voice mode stops waiting.
    nonisolated static let replyLimit: TimeInterval = 180

    enum ReplyCheck: Equatable { case wait, readChat, giveUp }

    /// What to do about a reply that is expected and not written in full yet. `quiet` is the time since its last frame.
    /// Frames stop for good when the voice socket closes mid-reply or the coordinator restarts, and the "done" frame
    /// then never comes. The finished reply is still kept as a chat entry, so the chat is read for it: at once when the
    /// socket closed, after `replyQuiet` otherwise (a tool can run that long with no frame), then every
    /// `replyReadEvery`. After `replyLimit` with nothing, voice mode listens again.
    nonisolated static func replyCheck(quiet: TimeInterval, socketDropped: Bool, sinceRead: TimeInterval) -> ReplyCheck {
        if quiet >= replyLimit { return .giveUp }
        guard socketDropped || quiet >= replyQuiet else { return .wait }
        return sinceRead >= replyReadEvery ? .readChat : .wait
    }

    /// What is left to say of `full` (the reply's spoken part as the chat keeps it) after `received` (the text that
    /// arrived in frames), compared without white space, which the two copies do not share. Empty when everything
    /// arrived. Nil when `received` is not how `full` begins: then what was said cannot be placed in it.
    nonisolated static func unspoken(of full: String, after received: String) -> String? {
        var index = full.startIndex
        for character in received where !character.isWhitespace {
            while index < full.endIndex, full[index].isWhitespace { index = full.index(after: index) }
            // More arrived than the chat's copy holds: nothing is left.
            guard index < full.endIndex else { return "" }
            guard full[index] == character else { return nil }
            index = full.index(after: index)
        }
        return String(full[index...])
    }

    private func watch(_ reply: Reply) {
        replyWatch?.cancel()
        replyWatch = Task { [weak self] in
            var lastRead = Date.distantPast
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !Task.isCancelled, self.started, self.reply === reply, !reply.finished, !reply.done else { return }
                let quiet = Date().timeIntervalSince(reply.lastFrame)
                switch Self.replyCheck(quiet: quiet, socketDropped: reply.socketDropped, sinceRead: Date().timeIntervalSince(lastRead)) {
                case .wait:
                    continue
                case .readChat:
                    lastRead = Date()
                    let text = await self.chatEntry(reply)
                    // The "done" frame may have come meanwhile.
                    guard self.started, self.reply === reply, !reply.finished, !reply.done else { return }
                    guard let text else { continue }
                    voiceLog(String(format: "reply: no frame for %.0f s (socket closed: %@); reading the rest from the chat", quiet, reply.socketDropped ? "yes" : "no"))
                    self.finishFromChat(reply, text: text)
                    return
                case .giveUp:
                    voiceLog(String(format: "reply: no frame and no chat entry for %.0f s; listening again", quiet))
                    self.showsInChat = true
                    self.finishReply()
                    return
                }
            }
        }
    }

    /// The reply's chat entry, once the reply is written in full.
    private func chatEntry(_ reply: Reply) async -> String? {
        guard let transport = store?.chatTransport,
              let data = try? await transport.send(path: "/api/device/chat?limit=10", method: "GET", body: nil),
              let page = try? JSONDecoder().decode(ChatPage.self, from: data) else { return nil }
        return page.entries.first { $0.id == "umpi:answer:\(reply.id)" }?.text
    }

    /// The reply is written in full, but its last frames did not arrive: speaks what is left of it from the chat entry.
    private func finishFromChat(_ reply: Reply, text: String) {
        reply.done = true
        let lead = Self.spokenLead(text)
        if lead != text.trimmingCharacters(in: .whitespacesAndNewlines) { showsInChat = true }
        // An answer after a tool can be all the chat keeps, so the current part alone is tried too.
        if let rest = Self.unspoken(of: lead, after: reply.received) ?? Self.unspoken(of: lead, after: reply.receivedPart) {
            reply.pendingText += rest
        } else {
            // What was said cannot be placed in the chat's copy: nothing is repeated, and the chat has it all.
            showsInChat = true
        }
        flush(reply, all: true)
        if !reply.spokeAnything || !speaker.isBusy { finishReply() }
    }

    private func finishReply() {
        guard let reply, !reply.finished else { return }
        voiceLog("reply finished (spoke anything: \(reply.spokeAnything)); listening")
        reply.finished = true
        self.reply = nil
        audio.replyEnded()
        if phase != .paused, phase != .hearing { listen() }
    }

    /// Stops Umpi's reply; with `note`, the next message tells Umpi where the owner cut it off.
    private func stopReply(note: Bool) {
        finalWaiter?.cancel(); finalWaiter = nil; transcribing = false
        let wasSpeaking = speaker.isBusy
        speaker.stop()
        guard let reply, !reply.finished else { return }
        reply.finished = true
        // Only a reply not yet heard in full was cut off.
        if note, !reply.done || wasSpeaking || !reply.pendingText.isEmpty { interrupted = (reply.id, reply.heard) }
        self.reply = nil
    }

    // MARK: The socket

    private func stayConnected() async {
        var delay: UInt64 = 1
        while !Task.isCancelled {
            guard let request = store?.chatSocketRequest() else { return }
            let task = session.webSocketTask(with: request)
            socket = task
            task.resume()
            do {
                while !Task.isCancelled {
                    let message = try await task.receive()
                    delay = 1
                    if case .string(let text) = message, let data = text.data(using: .utf8), let frame = try? JSONDecoder().decode(Frame.self, from: data) { receive(frame) }
                }
            } catch {
                // Frames sent while the socket is closed are lost; the reply is then read from the chat (`watch`).
                if let reply, !reply.finished, !reply.done, !Task.isCancelled { reply.socketDropped = true; voiceLog("voice socket closed while a reply was expected") }
            }
            task.cancel(with: .goingAway, reason: nil)
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 8)
        }
    }

    // MARK: Text

    /// Whole sentences, and what is left; a long run without an end is split at a comma or space.
    nonisolated static func sentences(_ text: String, all: Bool) -> ([String], String) {
        var sentences: [String] = []
        var current = ""
        let characters = Array(text)
        var i = 0
        while i < characters.count {
            let c = characters[i]
            current.append(c)
            let next = i + 1 < characters.count ? characters[i + 1] : nil
            let ends = (".!?…".contains(c) && (next == nil ? false : next!.isWhitespace || next == "\"" || next == ")")) || c == "\n"
            if ends {
                // Keep closing quotes or brackets with the sentence.
                while i + 1 < characters.count, "\")'”’".contains(characters[i + 1]) { i += 1; current.append(characters[i]) }
                if !current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { sentences.append(current.trimmingCharacters(in: .whitespacesAndNewlines)) }
                current = ""
            } else if current.count > 220, let cut = current.lastIndex(where: { $0 == "," || $0 == ";" || $0 == " " }) {
                sentences.append(String(current[...cut]).trimmingCharacters(in: .whitespacesAndNewlines))
                current = String(current[current.index(after: cut)...])
            }
            i += 1
        }
        if all, !current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { sentences.append(current.trimmingCharacters(in: .whitespacesAndNewlines)); current = "" }
        return (sentences, current)
    }

    /// The chat's copy of a reply has no tags; its spoken part is what comes before the first table, code, list, or link.
    nonisolated static func spokenLead(_ text: String) -> String {
        var kept: [Substring] = []
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("|") || trimmed.hasPrefix("```") || trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("#")
                || trimmed.range(of: #"^\d+\. "#, options: .regularExpression) != nil || trimmed.contains("://") { break }
            kept.append(line)
        }
        return kept.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// What to say aloud: Markdown marks and links are not read out. An underscore inside a name, such as a tool's or a
    /// file's, becomes a space: run together, the parts are read as one unknown word and come out slurred.
    nonisolated static func speakable(_ sentence: String) -> String {
        var text = sentence
        text = text.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"https?://\S+"#, with: "the link", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(^|\s)(#{1,6}|[-*•]|\d+\.)\s+"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"[*_`~>|]"#, with: "", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// What Umpi is doing, from the tool it started.
    nonisolated static func describe(_ tool: String) -> String {
        let name = tool.lowercased()
        let labels: [(String, String)] = [("calendar", "Checking your calendar"), ("mail", "Looking through your mail"), ("reminder", "Checking reminders"),
            ("web", "Searching the web"), ("search_history", "Remembering"), ("history", "Remembering"), ("note", "Reading your notes"), ("vault", "Reading your notes"),
            ("today", "Reading today's note"), ("t3", "Checking your coding sessions"), ("coding", "Working on code"), ("browser", "Using the browser"),
            ("decide", "Sorting through it"), ("extract", "Sorting through it"), ("memory", "Remembering"), ("job", "Working on your Mac")]
        return labels.first { name.contains($0.0) }?.1 ?? "Working on it"
    }
}

/// Leaves out what Umpi puts between <chat> and </chat>: it is shown in the chat, never read aloud. Tags can arrive
/// split across frames, so a possible start of one is held until the next text.
struct SpokenFilter {
    static let open = "<chat>", close = "</chat>"
    private(set) var inShown = false
    private(set) var sawShown = false
    private var carry = ""

    mutating func feed(_ text: String, end: Bool = false) -> String {
        var input = carry + text
        carry = ""
        var spoken = ""
        while !input.isEmpty {
            let tag = inShown ? Self.close : Self.open
            if let found = input.range(of: tag) {
                if !inShown { spoken += input[..<found.lowerBound] }
                input = String(input[found.upperBound...])
                inShown.toggle()
                if inShown { sawShown = true }
                continue
            }
            let held = end ? 0 : Self.partialTag(at: input, tag)
            if !inShown { spoken += input.dropLast(held) }
            carry = String(input.suffix(held))
            input = ""
        }
        return spoken
    }

    /// How many characters at the end of `text` could be the start of `tag`.
    private static func partialTag(at text: String, _ tag: String) -> Int {
        for length in stride(from: min(tag.count - 1, text.count), through: 1, by: -1) where text.hasSuffix(tag.prefix(length)) { return length }
        return 0
    }
}
