import AVFoundation

/// Turns Umpi's sentences into speech with the owner's chosen voice, one at a time, and plays them through voice
/// mode's audio engine. Reports each sentence once it has been heard, so a cut-off reply keeps only what was said.
final class VoiceSpeaker: @unchecked Sendable {
    /// An iOS voice, or a Kokoro voice (`kokoro` is its id) with `kokoroSpeed` 1 as normal.
    struct Voice: Sendable { var identifier: String?; var rate: Float; var pitch: Float; var kokoro: String? = nil; var kokoroSpeed: Float = 1 }
    enum Event: Sendable { case started(String), heard(String), idle }

    private let audio: VoiceAudio
    private let queue = DispatchQueue(label: "umpi.voice.speaker")
    private let synthesizer = AVSpeechSynthesizer()
    private var pending: [String] = []
    private var writing = false
    private var generation = 0
    /// Buffers of a sentence still to be played, by sentence number.
    private var unplayed: [Int: Int] = [:]
    private var finishedWriting: Set<Int> = []
    private var texts: [Int: String] = [:]
    private var announced: Set<Int> = []
    /// Stretches written for the current reply.
    private var written = 0
    private var next = 0
    /// Read and written on `queue` only; `voice` reaches it from other threads.
    private var _voice = Voice(identifier: nil, rate: AVSpeechUtteranceDefaultSpeechRate, pitch: 1)
    var voice: Voice {
        get { queue.sync { _voice } }
        set { queue.async { self._voice = newValue } }
    }
    var onEvent: (@Sendable (Event) -> Void)?

    init(audio: VoiceAudio) {
        self.audio = audio
        #if os(iOS)
        synthesizer.usesApplicationAudioSession = true
        #endif
    }

    func say(_ sentence: String) {
        queue.async { self.pending.append(sentence); self.writeNext() }
    }

    /// Stops at once and forgets what was not spoken yet. Playback stops on the same queue that plays, so a buffer
    /// being handed to the player at this moment cannot start after the stop.
    func stop() {
        queue.async {
            self.generation += 1
            self.pending.removeAll()
            self.unplayed.removeAll(); self.finishedWriting.removeAll(); self.texts.removeAll(); self.announced.removeAll()
            self.written = 0
            self.writing = false
            self.synthesizer.stopSpeaking(at: .immediate)
            self.audio.stopPlayback()
        }
    }

    /// True while a sentence is being written or played.
    var isBusy: Bool { queue.sync { writing || !pending.isEmpty || !unplayed.isEmpty } }

    private func writeNext() {
        guard !writing, !pending.isEmpty else { return }
        // Only Kokoro's stretches are capped; an iOS voice reads any length the same.
        let (text, taken) = Self.nextStretch(of: pending, first: written == 0, limit: _voice.kokoro != nil ? Self.stretchLimit : .max)
        pending.removeFirst(taken)
        written += 1
        writing = true
        let number = next; next += 1
        let generation = self.generation
        texts[number] = text
        unplayed[number] = 0
        if let kokoro = _voice.kokoro { speakWithKokoro(text, voice: kokoro, number: number, generation: generation); return }
        writeWithApple(text, number: number, generation: generation)
    }

    /// The most characters Kokoro speaks as one stretch. Kokoro talks faster the longer its input is, and swallows short
    /// words: measured on six invented replies, a stretch of up to 250 characters was heard as well as single sentences,
    /// and a whole reply as one stretch had about 2.5 times the word errors at 10% less time per character. Past about
    /// 510 phonemes FluidAudio also cuts the input at a space, which can fall mid-sentence.
    static let stretchLimit = 250

    /// The next stretch to speak from the waiting sentences, and how many of them it takes. A reply's first sentence
    /// goes alone, so speech starts soon. After that, waiting sentences join into one stretch, so there are fewer
    /// seams, up to `limit` characters: always whole sentences, and the rest stay waiting for the next stretch. A
    /// sentence longer than the limit goes alone.
    static func nextStretch(of pending: [String], first: Bool, limit: Int = stretchLimit) -> (text: String, taken: Int) {
        guard var text = pending.first else { return ("", 0) }
        var taken = 1
        guard !first else { return (text, taken) }
        for sentence in pending.dropFirst() {
            guard sentence.count < limit - text.count else { break }
            text += " " + sentence
            taken += 1
        }
        return (text, taken)
    }

    /// Kokoro makes the whole stretch at once, then it plays; if it fails, this stretch uses the iOS voice instead.
    private func speakWithKokoro(_ text: String, voice kokoro: String, number: Int, generation: Int) {
        let speed = _voice.kokoroSpeed
        Task {
            var samples: [Float]?, notReady = false
            do {
                samples = try await KokoroVoice.shared.speakIfReady(text, voice: kokoro, speed: speed)
                notReady = samples == nil
            } catch {}
            queue.async {
                guard generation == self.generation else { return }
                guard let samples, !samples.isEmpty, let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false),
                      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)) else {
                    voiceLog(notReady ? "kokoro not ready yet; using the iOS voice" : "kokoro failed for a stretch; using the iOS voice")
                    self.writeWithApple(text, number: number, generation: generation)
                    return
                }
                buffer.frameLength = AVAudioFrameCount(samples.count)
                samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
                if self.announced.insert(number).inserted { self.onEvent?(.started(text)) }
                self.unplayed[number, default: 0] += 1
                self.audio.play(buffer) { [weak self] in
                    guard let self else { return }
                    self.queue.async {
                        guard generation == self.generation else { return }
                        self.unplayed[number, default: 1] -= 1
                        self.settle(number)
                    }
                }
                // Made in full: the next stretch is made while this one plays.
                self.finishedWriting.insert(number)
                self.writing = false
                self.settle(number)
                self.writeNext()
            }
        }
    }

    private func writeWithApple(_ text: String, number: Int, generation: Int) {
        let utterance = AVSpeechUtterance(string: text)
        let voice = _voice
        if let identifier = voice.identifier, let chosen = AVSpeechSynthesisVoice(identifier: identifier) { utterance.voice = chosen }
        else { utterance.voice = VoiceCatalog.bestDefault() }
        utterance.rate = voice.rate
        utterance.pitchMultiplier = voice.pitch
        utterance.preUtteranceDelay = 0
        utterance.postUtteranceDelay = 0
        synthesizer.write(utterance) { [weak self] buffer in
            guard let self else { return }
            let pcm = buffer as? AVAudioPCMBuffer
            self.queue.async {
                guard generation == self.generation else { return }
                guard let pcm, pcm.frameLength > 0 else {
                    // The sentence is fully written; the next one starts while this one plays.
                    self.finishedWriting.insert(number)
                    self.writing = false
                    self.settle(number)
                    self.writeNext()
                    return
                }
                if self.announced.insert(number).inserted { self.onEvent?(.started(text)) }
                self.unplayed[number, default: 0] += 1
                self.audio.play(pcm) { [weak self] in
                    guard let self else { return }
                    self.queue.async {
                        guard generation == self.generation else { return }
                        self.unplayed[number, default: 1] -= 1
                        self.settle(number)
                    }
                }
            }
        }
    }

    private func settle(_ number: Int) {
        guard finishedWriting.contains(number), unplayed[number] == 0 else { return }
        unplayed[number] = nil; finishedWriting.remove(number); announced.remove(number)
        if let text = texts.removeValue(forKey: number) { onEvent?(.heard(text)) }
        if unplayed.isEmpty, pending.isEmpty, !writing { written = 0; onEvent?(.idle) }
    }
}

/// The voices installed on this phone, best first.
enum VoiceCatalog {
    static func voices(language: String = Locale.current.language.languageCode?.identifier ?? "en") -> [AVSpeechSynthesisVoice] {
        AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.hasPrefix(language) && !$0.voiceTraits.contains(.isNoveltyVoice) }
            .sorted { ($0.quality.rawValue, $0.voiceTraits.contains(.isPersonalVoice) ? 1 : 0, $1.name) > ($1.quality.rawValue, $1.voiceTraits.contains(.isPersonalVoice) ? 1 : 0, $0.name) }
    }

    /// The best installed voice for the phone's language and region.
    static func bestDefault() -> AVSpeechSynthesisVoice? {
        let all = voices().filter { !$0.voiceTraits.contains(.isPersonalVoice) }
        let region = Locale.current.identifier.replacingOccurrences(of: "_", with: "-")
        return all.first { $0.language == region } ?? all.first ?? AVSpeechSynthesisVoice(language: region)
    }

    static func quality(_ voice: AVSpeechSynthesisVoice) -> String {
        if voice.voiceTraits.contains(.isPersonalVoice) { return "Personal Voice" }
        switch voice.quality {
        case .premium: return "Premium"
        case .enhanced: return "Enhanced"
        default: return "Basic"
        }
    }

    static func accent(_ voice: AVSpeechSynthesisVoice) -> String {
        Locale.current.localizedString(forIdentifier: voice.language) ?? voice.language
    }
}
