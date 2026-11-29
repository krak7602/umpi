import Foundation
import XCTest
@testable import Umpi

final class VoiceTests: XCTestCase {
    func testTurnWaitsLongerWhenWordsTrailOff() {
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Remind me at six.", pause: 1.2), 1.2)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "What time is it?", pause: 1.2), 1.2)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Add buy milk to my list", pause: 1.2), 1.2)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Add buy milk and", pause: 1.2), 2.5)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "I was thinking, um", pause: 1.2), 2.5)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "So the thing is,", pause: 1.2), 2.5)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Because", pause: 1.6), 3.2, "twice the pause when that is longer")
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "", pause: 1.2), 1.2)
        // With the turn detector's view of the pause.
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Remind me at six.", pause: 1.2, finished: true), 0.72, accuracy: 0.001)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Remind me at six.", pause: 1.2, finished: false), 5)
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Add milk and", pause: 1.2, finished: true), 2.5, "trailing words still wait")
        XCTAssertEqual(VoiceAudio.quietNeeded(after: "Okay", pause: 2.0, finished: false), 6)
    }

    /// The turn detector's input matches Whisper's feature extractor, and its output the original model, for a fixed
    /// signal (reference values from transformers 5.22 and onnxruntime 1.31 with `smart-turn-v3.2-gpu.onnx`).
    func testTurnDetectorMatchesTheReference() throws {
        let rate = 16_000.0
        let signal: [Float] = (0..<(3 * 16_000)).map { i in
            let t = Double(i) / rate, fade = 1 - Double(i) / Double(3 * 16_000 - 1)
            return Float(0.3 * sin(2 * .pi * 220 * t) + 0.1 * sin(2 * .pi * 1375 * t + 0.5) * fade)
        }
        let detector = TurnDetector.shared
        let features = detector.features(signal)
        XCTAssertEqual(features.count, 80 * 800)
        for (mel, frame, expected) in [(0, 799, Float(0.9353)), (10, 700, 0.54803), (40, 790, -0.2589), (79, 500, -0.09088), (5, 0, -0.2589)] {
            XCTAssertEqual(features[mel * 800 + frame], expected, accuracy: 0.002, "mel \(mel), frame \(frame)")
        }
        let probability = try XCTUnwrap(detector.probability(signal))
        XCTAssertEqual(probability, 0.1446, accuracy: 0.04)
    }

    func testJoinedTurnsReadAsOne() {
        XCTAssertEqual(VoiceConversation.join("I need to plan the week.", "Also the gym."), "I need to plan the week. Also the gym.")
        XCTAssertEqual(VoiceConversation.join(nil, "Hello"), "Hello")
        XCTAssertEqual(VoiceConversation.join("", "Hello"), "Hello")
    }

    func testSpeaksWholeSentencesAndKeepsTheRest() {
        let (first, rest) = VoiceConversation.sentences("It's sunny. Take a jacket for tonight, though. It might", all: false)
        XCTAssertEqual(first, ["It's sunny.", "Take a jacket for tonight, though."])
        XCTAssertEqual(rest.trimmingCharacters(in: .whitespaces), "It might")
        let (end, left) = VoiceConversation.sentences(rest + " rain.", all: true)
        XCTAssertEqual(end, ["It might rain."])
        XCTAssertEqual(left, "")
    }

    func testASentenceEndNeedsWhatFollowsSoNumbersAndQuotesStayWhole() {
        XCTAssertEqual(VoiceConversation.sentences("It costs 3.50 today", all: false).0, [], "a decimal point is not an end")
        XCTAssertEqual(VoiceConversation.sentences("She said \"go.\" Then left", all: false).0, ["She said \"go.\""])
        XCTAssertEqual(VoiceConversation.sentences("Wait!", all: false).0, [], "the last sentence waits for more text, or the end")
        XCTAssertEqual(VoiceConversation.sentences("Line one\nLine two", all: false).0, ["Line one"])
    }

    func testAVeryLongSentenceIsSplitSoSpeechStartsSooner() {
        let long = String(repeating: "word, ", count: 60)
        let (parts, rest) = VoiceConversation.sentences(long, all: false)
        XCTAssertFalse(parts.isEmpty)
        XCTAssertTrue(parts.allSatisfy { $0.count <= 230 })
        XCTAssertLessThan(rest.count, 230)
    }

    func testMarkdownAndLinksAreNotReadOut() {
        XCTAssertEqual(VoiceConversation.speakable("**Two** meetings: see [the agenda](https://example.com/a)."), "Two meetings: see the agenda.")
        XCTAssertEqual(VoiceConversation.speakable("- Buy `milk`"), "Buy milk")
        XCTAssertEqual(VoiceConversation.speakable("Details at https://example.com/x?y=1 today"), "Details at the link today")
        XCTAssertEqual(VoiceConversation.speakable("### Summary"), "Summary")
        XCTAssertEqual(VoiceConversation.speakable("I ran `list_reminders` and read _all_ of daily_note.md."), "I ran list reminders and read all of daily note.md.",
                       "an underscore inside a name is a space, so its parts are read as words")
    }

    func testToolsBecomePlainWords() {
        XCTAssertEqual(VoiceConversation.describe("calendar_events"), "Checking your calendar")
        XCTAssertEqual(VoiceConversation.describe("web_search"), "Searching the web")
        XCTAssertEqual(VoiceConversation.describe("list_reminders"), "Checking reminders")
        XCTAssertEqual(VoiceConversation.describe("something_new"), "Working on it")
    }

    func testFramesDecode() throws {
        let text = try JSONDecoder().decode(VoiceConversation.Frame.self, from: Data(#"{"type":"speech","operationId":"message:telegram:app:x","part":1,"text":"Hi."}"#.utf8))
        XCTAssertEqual(text.part, 1); XCTAssertEqual(text.text, "Hi.")
        let done = try JSONDecoder().decode(VoiceConversation.Frame.self, from: Data(#"{"type":"speech","operationId":"x","done":true}"#.utf8))
        XCTAssertEqual(done.done, true)
        let chat = try JSONDecoder().decode(VoiceConversation.Frame.self, from: Data(#"{"type":"chat","latest":12}"#.utf8))
        XCTAssertEqual(chat.latest, 12)
    }

    func testWhatIsShownInTheChatIsNotSpokenEvenWhenItsTagsAreSplit() {
        var filter = SpokenFilter()
        var spoken = ""
        for piece in ["Plan B is cheaper. The numbers are in the chat.\n<ch", "at>\n| Plan | Cost |\n|---|---|\n| B | 10 |\n</c", "hat> Anything else?"] {
            spoken += filter.feed(piece)
        }
        spoken += filter.feed("", end: true)
        XCTAssertEqual(spoken, "Plan B is cheaper. The numbers are in the chat.\n Anything else?")
        XCTAssertTrue(filter.sawShown)
        var plain = SpokenFilter()
        XCTAssertEqual(plain.feed("Costs < 5 dollars"), "Costs < 5 dollars", "a lone < is not held forever")
        XCTAssertEqual(plain.feed("x <", end: false), "x ", "a possible tag start waits for the next text")
        XCTAssertEqual(plain.feed("", end: true), "<")
    }

    func testWaitingSentencesJoinIntoStretchesUpToALimit() {
        let waiting = ["It is dry until six.", "Take the bike.", "The parcel office closes at five.", "Anything else?"]
        XCTAssertEqual(VoiceSpeaker.nextStretch(of: waiting, first: true, limit: 45).text, "It is dry until six.", "a reply's first sentence goes alone")
        XCTAssertEqual(VoiceSpeaker.nextStretch(of: waiting, first: true, limit: 45).taken, 1)
        let next = VoiceSpeaker.nextStretch(of: Array(waiting.dropFirst()), first: false, limit: 50)
        XCTAssertEqual(next.text, "Take the bike. The parcel office closes at five.")
        XCTAssertEqual(next.taken, 2, "the rest stays waiting")
        XCTAssertEqual(VoiceSpeaker.nextStretch(of: waiting, first: false, limit: .max).taken, 4, "an iOS voice takes everything waiting")
        XCTAssertEqual(VoiceSpeaker.nextStretch(of: waiting, first: false, limit: 10).text, "It is dry until six.", "a sentence over the limit goes alone")
        XCTAssertEqual(VoiceSpeaker.nextStretch(of: [], first: false).taken, 0)
        // Whatever the limit, every sentence is spoken once and in order, in whole sentences.
        for limit in [10, 35, 50, 250] {
            var left = waiting, stretches: [String] = []
            while !left.isEmpty {
                let (text, taken) = VoiceSpeaker.nextStretch(of: left, first: stretches.isEmpty, limit: limit)
                XCTAssertGreaterThan(taken, 0)
                XCTAssertEqual(text, left.prefix(taken).joined(separator: " "))
                XCTAssertTrue(taken == 1 || text.count <= limit, "limit \(limit)")
                stretches.append(text)
                left.removeFirst(taken)
            }
            XCTAssertEqual(stretches.joined(separator: " "), waiting.joined(separator: " "))
        }
        // Sentences come in at no more than about 230 characters, so Kokoro's limit always holds a whole one.
        XCTAssertGreaterThanOrEqual(VoiceSpeaker.stretchLimit, 230)
    }

    func testASpeechWordGoesInOnlyWhereTheWordsReadLikeIt() {
        XCTAssertEqual(PhononTranscriber.likeness("Brandwell", "Brantwell"), 0.889, accuracy: 0.001)
        XCTAssertEqual(PhononTranscriber.likeness("Quill and", "Quillon"), 0.75, accuracy: 0.001, "spaces do not count")
        XCTAssertEqual(PhononTranscriber.likeness("twelve minutes.", "Dremm"), 0.154, accuracy: 0.001)
        XCTAssertEqual(PhononTranscriber.likeness("PLYNE.", "Plyne"), 1, "nor do case and punctuation")
        XCTAssertEqual(PhononTranscriber.likeness("", "Vexo"), 0)
        XCTAssertEqual(PhononTranscriber.likeness("?", "Vexo"), 0)
        XCTAssertTrue(PhononTranscriber.plausible([(heard: "Brandwell", word: "Brantwell"), (heard: "Zolo", word: "Zerlo")]))
        XCTAssertFalse(PhononTranscriber.plausible([(heard: "Brandwell", word: "Brantwell"), (heard: "twelve minutes.", word: "Dremm")]),
                       "one word put where the text reads nothing like it refuses the spotter's text")
        XCTAssertTrue(PhononTranscriber.plausible([]))
    }

    func testAReplyWhoseFramesStopIsReadFromTheChatAndTheWaitEnds() {
        typealias V = VoiceConversation
        XCTAssertEqual(V.replyCheck(quiet: 3, socketDropped: false, sinceRead: .infinity), .wait, "frames are still coming")
        XCTAssertEqual(V.replyCheck(quiet: 3, socketDropped: true, sinceRead: .infinity), .readChat, "the socket closed: read at once")
        XCTAssertEqual(V.replyCheck(quiet: 4, socketDropped: true, sinceRead: 1), .wait, "then every few seconds")
        XCTAssertEqual(V.replyCheck(quiet: V.replyQuiet, socketDropped: false, sinceRead: .infinity), .readChat)
        XCTAssertEqual(V.replyCheck(quiet: 60, socketDropped: false, sinceRead: V.replyReadEvery), .readChat, "a long tool run keeps being checked")
        XCTAssertEqual(V.replyCheck(quiet: V.replyLimit, socketDropped: false, sinceRead: 1), .giveUp)
        XCTAssertEqual(V.replyCheck(quiet: V.replyLimit + 5, socketDropped: true, sinceRead: .infinity), .giveUp)
    }

    func testOnlyWhatDidNotArriveIsReadFromTheChat() {
        let full = "It is dry until six.\n\nTake the bike, though."
        XCTAssertEqual(VoiceConversation.unspoken(of: full, after: ""), full, "nothing arrived: all of it")
        XCTAssertEqual(VoiceConversation.unspoken(of: full, after: "It is dry until six. Take"), " the bike, though.", "white space differs between the copies")
        XCTAssertEqual(VoiceConversation.unspoken(of: full, after: "It is dry until six. Take the bike, though."), "")
        XCTAssertEqual(VoiceConversation.unspoken(of: full, after: "It is dry until six. Take the bike, though. Anything else?"), "", "more arrived than the chat's lead holds")
        XCTAssertNil(VoiceConversation.unspoken(of: full, after: "Let me check the forecast."), "not how the chat's copy begins: nothing is repeated")
    }

    func testTheChatsCopySpeaksOnlyItsLead() {
        XCTAssertEqual(VoiceConversation.spokenLead("Plan B is cheaper.\n\n| Plan | Cost |\n|---|---|"), "Plan B is cheaper.")
        XCTAssertEqual(VoiceConversation.spokenLead("Here it is:\nhttps://example.com"), "Here it is:")
        XCTAssertEqual(VoiceConversation.spokenLead("Just talking."), "Just talking.")
    }

    // MARK: Finding speech by time

    /// A steady tone loud enough to be a voice, or a near silence, in buffers of `frames` samples at `rate`.
    private func feed(_ activity: inout VoiceActivity, seconds: Double, loud: Bool, frames: Int, rate: Double = 48_000,
                      track: Bool = true, each: ((VoiceActivity.Sound, VoiceActivity) -> Void)? = nil) {
        let total = Int((seconds * rate).rounded())
        var done = 0
        while done < total {
            let count = min(frames, total - done)
            let samples: [Float] = (0..<count).map { i in
                let t = Double(done + i) / rate
                return Float(loud ? 0.3 * sin(2 * .pi * 220 * t) : 0.0001 * sin(2 * .pi * 50 * t))
            }
            let sound = samples.withUnsafeBufferPointer { activity.analyze($0, rate: rate, strict: false, muted: false) }
            if track { activity.track(sound) }
            each?(sound, activity)
            done += count
        }
    }

    /// CoreAudio may deliver 10.7 ms, 20 ms, or 100 ms at a time; the owner speaking must count the same in each.
    func testSpeechHoldsTheTurnOpenWhateverTheBufferSize() {
        for frames in [512, 960, 4_800] {
            var activity = VoiceActivity()
            feed(&activity, seconds: 0.5, loud: false, frames: frames)
            activity.startTurn()
            var longestQuietWhileTalking = 0.0
            feed(&activity, seconds: 1.0, loud: true, frames: frames) { _, now in longestQuietWhileTalking = max(longestQuietWhileTalking, now.quiet) }
            XCTAssertLessThan(longestQuietWhileTalking, 0.05, "\(frames)-sample buffers: talking is not quiet")
            feed(&activity, seconds: 1.0, loud: false, frames: frames)
            XCTAssertEqual(activity.quiet, 1.0, accuracy: 0.1, "\(frames)-sample buffers: a second of quiet after talking")
            XCTAssertEqual(activity.heard, 2.0, accuracy: 0.001, "\(frames)-sample buffers: heard time is the audio's own length")
        }
    }

    func testAShortClickDoesNotHoldTheTurnOpen() {
        for frames in [512, 960, 4_800] {
            var activity = VoiceActivity()
            feed(&activity, seconds: 0.5, loud: false, frames: frames)
            activity.startTurn()
            feed(&activity, seconds: 0.4, loud: false, frames: frames)
            // About 20 ms of sound: less than the 40 ms within 100 ms that speech needs.
            feed(&activity, seconds: 0.02, loud: true, frames: min(frames, 960))
            feed(&activity, seconds: 0.4, loud: false, frames: frames)
            XCTAssertEqual(activity.quiet, 0.82, accuracy: 0.03, "\(frames)-sample buffers: a click does not reset the quiet")
        }
    }

    func testTheOwnerStartsTalkingAfterTheSameTimeWhateverTheBufferSize() {
        for frames in [512, 960, 4_800] {
            var quiet = VoiceActivity()
            feed(&quiet, seconds: 0.5, loud: false, frames: frames, track: false)
            feed(&quiet, seconds: 0.1, loud: true, frames: frames, track: false)
            XCTAssertFalse(quiet.started, "\(frames)-sample buffers: 100 ms of sound is not the owner starting")

            var talking = VoiceActivity()
            feed(&talking, seconds: 0.5, loud: false, frames: frames, track: false)
            feed(&talking, seconds: 0.3, loud: true, frames: frames, track: false)
            XCTAssertTrue(talking.started, "\(frames)-sample buffers: 300 ms of voice starts the owner's turn")
            XCTAssertTrue(talking.cutsIn, "\(frames)-sample buffers: and is enough to check for words over Umpi")
        }
    }

    func testVoicedTimeCountsOnlyThePartOfAStepInsideTheWindow() {
        var activity = VoiceActivity()
        activity.add(seconds: 0.02, voiced: true)
        activity.add(seconds: 0.02, voiced: false)
        XCTAssertEqual(activity.voiced(inLast: 0.03), 0.01, accuracy: 1e-9)
        XCTAssertEqual(activity.voiced(inLast: 1), 0.02, accuracy: 1e-9)
        activity.clearRecent()
        XCTAssertEqual(activity.voiced(inLast: 1), 0)
    }

    // MARK: Phonon-2's time limit

    func testASlowTranscriptionIsNotWaitedForAfterTheLimit() async {
        let started = Date()
        let late = await VoiceConversation.firstOf(seconds: 0.2) { () -> String? in
            try? await Task.sleep(for: .seconds(5))
            return "too late"
        }
        XCTAssertNil(late ?? nil)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2, "the limit returns without waiting for the work")
        let quick = await VoiceConversation.firstOf(seconds: 2) { () -> String? in "in time" }
        XCTAssertEqual(quick ?? nil, "in time")
        XCTAssertEqual(VoiceConversation.phononLimit(60), 7, accuracy: 0.001)
    }

    func testAReplyAllForTheChatSpeaksNothing() {
        var filter = SpokenFilter()
        let spoken = filter.feed("<chat>| Day | Rain |\n| Mon | 2 mm |</chat>") + filter.feed("", end: true)
        XCTAssertEqual(spoken, "")
        XCTAssertTrue(filter.sawShown, "voice mode then points to the chat instead of reading the table")
    }
}
