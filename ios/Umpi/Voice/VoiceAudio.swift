import AVFoundation
import Speech

/// Voice mode's sound, on the audio thread: the microphone with the phone's echo cancellation, finding when the owner
/// starts and stops talking, transcribing on the phone as they talk, and playing Umpi's speech through the same engine,
/// so the echo canceller knows Umpi's voice and does not take it for the owner's.
final class VoiceAudio: @unchecked Sendable {
    enum Mode: Sendable { case off, waiting, listening, replying, probing }
    enum Event: Sendable {
        /// The owner started talking; `cutIn` when it was over Umpi's reply.
        case started(cutIn: Bool)
        /// Words so far, and the final text once the recognizer has it.
        case words(String, final: Bool, turn: Int)
        /// The owner stopped talking for the set pause, with the turn's audio for a better transcription. `cut` when it
        /// ended only because it reached the recognizer's time limit, so the owner is likely still talking.
        case ended(turn: Int, audio: TurnAudio?, cut: Bool)
        /// Loud enough to be the owner over Umpi's voice: lower Umpi while words are checked.
        case maybeCutIn
        /// It was not words after all.
        case notCutIn
        case level(Float)
        case failed(String)
    }

    // Threads. The engine's graph (`engine`, `player`, `playerFormat`, `running`, `observers`) changes only on `control`:
    // voice mode's start and stop (main), a restart after a route change (any thread), and speech to play (the
    // speaker's queue). The tap thread never waits for `control`, as stopping the engine waits for the tap.
    // `recognition` guards the recognizer's request and task, which the tap thread, the recognizer, and the main side
    // all reach. `lock` guards the settings and counters below; no lock is taken while holding another.
    private let control = DispatchQueue(label: "umpi.voice.audio")
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let lock = NSLock()
    private let recognition = NSLock()
    private var observers: [NSObjectProtocol] = []
    /// Started and not stopped: only then is a stopped engine started again.
    private var running = false
    var onEvent: (@Sendable (Event) -> Void)?

    // Settings the main side changes.
    private var _mode = Mode.off
    var mode: Mode {
        get { lock.withLock { _mode } }
        set { lock.withLock { _mode = newValue; if newValue != .probing { probeStarted = nil } } }
    }
    private var _pause = 1.2
    var pause: Double { get { lock.withLock { _pause } } set { lock.withLock { _pause = newValue } } }

    /// The quiet that ends a turn. `finished` is the turn detector's view of this pause: when the owner sounds finished, a
    /// short pause; when they sound mid-thought, up to 5 s (three times the set pause, if longer). Without it, the set
    /// pause. Words that trail off ("…and", "…so I", "…um") always wait at least 2.5 s, as people pause to think there.
    static func quietNeeded(after words: String, pause: Double, finished: Bool? = nil) -> Double {
        if finished == false { return max(5, pause * 3) }
        if trails(words) { return max(pause * 2, 2.5) }
        return finished == true ? max(0.6, pause * 0.6) : pause
    }

    static func trails(_ words: String) -> Bool {
        let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let last = trimmed.last else { return false }
        if last == "," || last == "-" || last == "…" { return true }
        if ".?!".contains(last) { return false }
        let word = trimmed.split(whereSeparator: { $0 == " " }).last.map { $0.lowercased().trimmingCharacters(in: .punctuationCharacters) } ?? ""
        return trailingWords.contains(word)
    }
    private static let trailingWords: Set<String> = [
        "and", "but", "or", "so", "because", "cause", "like", "um", "uh", "er", "erm", "hmm", "the", "a", "an", "to", "of",
        "for", "with", "in", "on", "at", "from", "about", "that", "which", "who", "if", "when", "then", "maybe", "also",
        "i", "i'm", "my", "your", "is", "was", "are", "it's", "gonna", "want", "just", "kind", "sort", "basically", "actually",
    ]
    private var _cutIn = true
    /// With cutting in off, the microphone is not used while Umpi speaks, so its voice is played without echo
    /// cancellation, which can briefly turn speech down when it thinks someone is talking over it.
    var cutIn: Bool {
        get { lock.withLock { _cutIn } }
        set {
            let changed = lock.withLock { () -> Bool in defer { _cutIn = newValue }; return _cutIn != newValue }
            if changed { control.async { self.restart() } }
        }
    }
    private var _muted = false
    var muted: Bool { get { lock.withLock { _muted } } set { lock.withLock { _muted = newValue } } }

    // Audio-thread state.
    private var preroll: [AVAudioPCMBuffer] = []
    private var prerollFrames = 0
    /// Voiced and quiet time, by the audio's own length rather than by how many buffers arrived.
    private var activity = VoiceActivity()
    /// Seconds until the next level is reported.
    private var levelDue = 0.0
    /// When the recognizer's words for this turn last changed; the turn ends when they stop changing, however noisy.
    private var lastWordsChange: Date?
    private var lastWords = ""
    /// The turn's audio from just before the owner started, for the transcriber; at most about a minute.
    private var turnAudio: [AVAudioPCMBuffer] = []
    private var turnAudioFrames = 0
    /// The turn detector was asked about the current pause; its answer, for that pause only, is `_finished`.
    private var pauseChecked = false
    private var pauseNumber = 0
    private var _finished: Bool?
    private var probeStarted: Date?
    /// Set when words over Umpi's voice made it the owner's turn; the audio thread then starts counting afresh.
    private var _promoted = false
    /// Set on `control` when the engine is configured, read on the tap thread.
    private var _inputRate = 48_000.0
    private var inputRate: Double { lock.withLock { _inputRate } }

    // Recognition: one request per owner turn, under `recognition`.
    private let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    /// False once stopped: a tap still running at that moment cannot start a new recognition.
    private var accepting = false
    private var turn = 0

    // Playback, on `control`; the counters under `lock`.
    private var playerFormat: AVAudioFormat?
    private var queuedFrames = 0
    /// Counts `stopPlayback()` calls: a buffer that finishes after a stop no longer counts as queued.
    private var playback = 0
    private var emptySince: Date?
    private var loggedFormat = false

    static func permissions() async -> String? {
        guard await AVAudioApplication.requestRecordPermission() else { return "Allow the microphone for Umpi in Settings to talk to it." }
        let speech = await withCheckedContinuation { continuation in SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) } }
        guard speech == .authorized else { return "Allow speech recognition for Umpi in Settings to talk to it." }
        return nil
    }

    func start() throws {
        TurnDetector.shared.prepare()
        try control.sync {
            guard !running else { return }
            try configure()
            running = true
            recognition.withLock { accepting = true }
            let center = NotificationCenter.default
            // A call, Siri, or a route change stops the engine; start it again. Turning on echo cancellation changes the
            // audio setup once just after starting, which stops the microphone without this. The notifications come on
            // any thread; the restart runs on `control`.
            observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
                guard let self else { return }
                self.control.async { self.restart() }
            })
            #if os(iOS)
            observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
                let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
                guard type == .ended, let self else { return }
                self.control.async { self.restart() }
            })
            #endif
        }
    }

    func stop() {
        control.sync {
            guard running else { return }
            running = false
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            mode = .off
            endRecognition(cancel: true, closing: true)
            lock.withLock { playback += 1; queuedFrames = 0; emptySince = nil }
            player.stop()
            removeTaps()
            engine.stop()
            #if os(iOS)
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            #endif
        }
    }

    /// Starts the engine again if it stopped; safe to call any time, from any thread.
    func ensureRunning() { control.async { if self.running, !self.engine.isRunning { self.restart() } } }

    /// On `control` only.
    private func restart() {
        dispatchPrecondition(condition: .onQueue(control))
        guard running else { return }
        engine.stop()
        removeTaps()
        do { try configure() } catch { onEvent?(.failed("The microphone stopped: \(error.localizedDescription)")) }
    }

    /// Removing a tap from a node that is not attached raises an exception, so only attached nodes are touched.
    private func removeTaps() {
        engine.inputNode.removeTap(onBus: 0)
        if player.engine != nil { player.removeTap(onBus: 0) }
    }

    /// On `control` only.
    private func configure() throws {
        dispatchPrecondition(condition: .onQueue(control))
        let processing = cutIn
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: processing ? .voiceChat : .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        #endif
        let input = engine.inputNode
        if input.isVoiceProcessingEnabled != processing { try input.setVoiceProcessingEnabled(processing) }
        // Echo cancellation turns other sound down by default; it should not touch anything else on the phone.
        if processing { input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min) }
        #if os(iOS)
        voiceLog("audio: echo cancellation \(processing ? "on" : "off"), \(Int(session.sampleRate)) Hz, route \(session.currentRoute.outputs.map(\.portType.rawValue).joined(separator: ","))")
        #else
        // The Mac has no audio session: the engine uses the default input and output devices.
        voiceLog("audio: echo cancellation \(processing ? "on" : "off"), \(Int(input.outputFormat(forBus: 0).sampleRate)) Hz")
        #endif
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw VoiceError("The phone gave no microphone format.") }
        lock.withLock { _inputRate = format.sampleRate }
        voiceLog("microphone: \(format.channelCount) channels, \(Int(format.sampleRate)) Hz, \(format.isInterleaved ? "interleaved" : "separate channels")")
        // The recognizer gets one channel: with echo cancellation, a Mac's microphone can deliver several, and the
        // recognizer then hears no speech at all.
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(format.sampleRate / 50), format: format) { [weak self] buffer, _ in
            guard let self, let mono = Self.firstChannel(buffer) else { return }
            self.heard(mono)
        }
        if player.engine == nil { engine.attach(player) }
        // The player is connected, and its level measured, once the first speech gives its format.
        if let playerFormat {
            engine.connect(player, to: engine.mainMixerNode, format: playerFormat)
            player.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in self?.measureOutput(buffer) }
        }
        engine.prepare()
        try engine.start()
        // Speech that was waiting when the engine stopped plays on.
        if playerFormat != nil, lock.withLock({ queuedFrames > 0 }), !player.isPlaying { player.play() }
    }

    // MARK: Listening

    private func heard(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return }
        let mode = self.mode, muted = self.muted
        let rate = inputRate
        let count = Int(buffer.frameLength)
        let strict = mode == .replying || mode == .probing
        let sound = activity.analyze(UnsafeBufferPointer(start: data[0], count: count), rate: rate, strict: strict, muted: muted)
        levelDue -= sound.seconds
        if levelDue <= 0, mode == .listening || mode == .waiting {
            levelDue = 0.04
            onEvent?(.level(muted ? 0 : min(1, max(0, (sound.loudest - activity.floorDB) / 40))))
        }
        // The last 400 ms, so the first syllable is not lost.
        if let copy = buffer.copy() as? AVAudioPCMBuffer { preroll.append(copy); prerollFrames += count }
        while prerollFrames - Int(preroll.first?.frameLength ?? 0) > Int(rate * 0.4) { prerollFrames -= Int(preroll.removeFirst().frameLength) }

        switch mode {
        case .off:
            break
        case .waiting:
            if activity.started { begin(cutIn: false) }
        case .listening:
            if lock.withLock({ defer { _promoted = false }; return _promoted }) {
                activity.startTurn(); pauseChecked = false
                lock.withLock { pauseNumber += 1; _finished = nil }
            }
            appendToRecognition(buffer)
            keep(buffer)
            activity.track(sound)
            let speaking = sound.speaking
            let silent = activity.quiet, heard = activity.heard
            if speaking, pauseChecked {
                // Talking again: the next pause gets its own answer.
                pauseChecked = false
                lock.withLock { pauseNumber += 1; _finished = nil }
            } else if !speaking, !pauseChecked, silent >= 0.3, let audio = TurnAudio(lastSeconds(8.2)) {
                pauseChecked = true
                let pause = lock.withLock { pauseNumber }
                TurnDetector.shared.check(audio) { [weak self] probability, took in
                    guard let self, let probability else { return }
                    let current = self.lock.withLock { () -> Bool in
                        guard self.pauseNumber == pause else { return false }
                        self._finished = probability >= 0.5
                        return true
                    }
                    voiceLog(String(format: "turn detector: %.2f finished (%@) in %.0f ms", probability, current ? "used" : "too late", took * 1000))
                }
            }
            let quietFor = silent
            let (quiet, wordsSettled, noWords) = lock.withLock { () -> (Double, Bool, Bool) in
                let quiet = Self.quietNeeded(after: lastWords, pause: _pause, finished: _finished)
                guard let changed = lastWordsChange else { return (quiet, false, true) }
                // Words that stopped changing end a turn in a room too noisy to fall quiet, but only after a moment without
                // speech: a recognizer that stalls (such as while a model compiles) must not cut the owner off mid-sentence.
                let unchanged = Date().timeIntervalSince(changed)
                return (quiet, unchanged >= quiet + 0.6 && (quietFor >= 0.3 || unchanged >= quiet + 4), false)
            }
            // About once a second.
            if Int(heard) != Int(heard - sound.seconds) {
                voiceLog(String(format: "listening: loudest %.0f dB, floor %.0f dB, voiced %.0f of %.0f ms, quiet %.1f of %.1f s, heard %.1f s, words %@",
                             sound.loudest, activity.floorDB, sound.voiced * 1000, sound.seconds * 1000, silent, quiet, heard, noWords ? "none" : (wordsSettled ? "settled" : "changing")))
            }
            // Ends on quiet, on words that stopped changing, after 55 s, or after 8 s of sound with no words at all.
            if silent >= quiet || wordsSettled || heard >= 55 || (noWords && heard >= 8) {
                let finished = lock.withLock { _finished }
                let cut = silent < quiet && !wordsSettled && !noWords
                voiceLog("turn ended: \(silent >= quiet ? "quiet" : wordsSettled ? "words settled" : noWords ? "no words" : "too long") after waiting \(quiet) s (sounded \(finished.map { $0 ? "finished" : "mid-thought" } ?? "unknown"))")
                self.mode = .replying
                endRecognitionAudio()
                let audio = TurnAudio(turnAudio)
                turnAudio = []; turnAudioFrames = 0
                onEvent?(.ended(turn: recognition.withLock { turn }, audio: audio, cut: cut))
            }
        case .replying:
            guard cutIn, activity.cutsIn else { break }
            // Maybe the owner: lower Umpi and check for words before stopping it.
            lock.withLock { _mode = .probing; probeStarted = Date() }
            onEvent?(.maybeCutIn)
            startRecognition()
        case .probing:
            appendToRecognition(buffer)
            keep(buffer)
            // Ends only while still probing: words may have just made it the owner's turn.
            let expired = lock.withLock { () -> Bool in
                guard _mode == .probing, let started = probeStarted, Date().timeIntervalSince(started) > 1.6 else { return false }
                _mode = .replying; probeStarted = nil
                return true
            }
            if expired {
                endRecognition(cancel: true)
                activity.clearRecent()
                onEvent?(.notCutIn)
            }
        }
    }

    /// The owner started talking: transcribe from just before, then keep streaming.
    private func begin(cutIn: Bool) {
        mode = .listening
        activity.startTurn()
        activity.clearRecent()
        if !cutIn { startRecognition() }
        onEvent?(.started(cutIn: cutIn))
    }

    /// On the tap thread.
    private func startRecognition() {
        endRecognition(cancel: true)
        guard let recognizer, recognizer.isAvailable else { onEvent?(.failed("Speech recognition is not available right now.")); return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        // The owner's speech words: names and terms it would otherwise write as something that sounds like them.
        request.contextualStrings = SpeechWords.cached
        request.taskHint = .dictation
        // On the phone's own model when it has one.
        if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
        voiceLog("recognition started (on device: \(recognizer.supportsOnDeviceRecognition), locale \(recognizer.locale.identifier))")
        let turn = recognition.withLock { self.turn += 1; return self.turn }
        lock.withLock { lastWords = ""; lastWordsChange = nil }
        turnAudio = []; turnAudioFrames = 0
        pauseChecked = false
        lock.withLock { pauseNumber += 1; _finished = nil }
        for buffer in preroll { request.append(buffer); keep(buffer) }
        let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            if let result {
                let text = result.bestTranscription.formattedString
                // Words while checking a possible cut-in: two or more is the owner talking.
                // Checked and changed in one step, so the probe running out at the same moment cannot undo it.
                let promoted = text.split(separator: " ").count >= 2 && self.lock.withLock { () -> Bool in
                    guard self._mode == .probing else { return false }
                    self._mode = .listening; self.probeStarted = nil; self._promoted = true
                    return true
                }
                if promoted { self.onEvent?(.started(cutIn: true)) }
                self.lock.withLock { if text != self.lastWords { self.lastWords = text; self.lastWordsChange = text.isEmpty ? nil : Date() } }
                self.onEvent?(.words(text, final: result.isFinal, turn: turn))
            } else if let error {
                voiceLog("recognition error: \(error.localizedDescription)")
                self.onEvent?(.words("", final: true, turn: turn))
            }
        }
        // Stopped meanwhile: this recognition is not kept.
        let kept = recognition.withLock { () -> Bool in
            guard accepting else { return false }
            self.request = request; self.task = task
            return true
        }
        if !kept { task.cancel() }
    }

    /// The turn's last `seconds` of audio, for the turn detector.
    private func lastSeconds(_ seconds: Double) -> [AVAudioPCMBuffer] {
        var frames = 0, pieces: [AVAudioPCMBuffer] = []
        for buffer in turnAudio.reversed() {
            pieces.append(buffer)
            frames += Int(buffer.frameLength)
            if Double(frames) >= inputRate * seconds { break }
        }
        return pieces.reversed()
    }

    /// Keeps a copy of the turn's audio for the transcriber, up to about a minute.
    private func keep(_ buffer: AVAudioPCMBuffer) {
        guard turnAudioFrames < Int(inputRate * 60), let copy = buffer.copy() as? AVAudioPCMBuffer else { return }
        turnAudio.append(copy)
        turnAudioFrames += Int(copy.frameLength)
    }

    /// The owner left mid-turn: stop listening and let the recognizer give its final words for what was heard.
    func endTurn() {
        mode = .off
        endRecognitionAudio()
    }

    /// Ends the current recognition; `closing` also refuses new ones until the next start.
    private func endRecognition(cancel: Bool, closing: Bool = false) {
        let (request, task) = recognition.withLock { () -> (SFSpeechAudioBufferRecognitionRequest?, SFSpeechRecognitionTask?) in
            defer { self.request = nil; self.task = nil; if closing { accepting = false } }
            return (self.request, self.task)
        }
        if cancel { task?.cancel() } else { request?.endAudio() }
    }

    /// No more audio for this turn; the recognizer gives its final words for what it has.
    private func endRecognitionAudio() { recognition.withLock { request?.endAudio() } }

    private func appendToRecognition(_ buffer: AVAudioPCMBuffer) { recognition.withLock { request?.append(buffer) } }

    // MARK: Speaking

    /// Plays one buffer of Umpi's speech; `played` runs on the audio thread when it has been heard, or at once when
    /// voice mode is stopped. Call from one queue at a time (the speaker's).
    func play(_ buffer: AVAudioPCMBuffer, played: @escaping @Sendable () -> Void) {
        // A copy: the synthesizer may reuse its buffer for the next piece before this one has played.
        guard let float = Self.floatCopy(buffer) else { played(); return }
        let scheduled = control.sync { () -> Bool in
            guard running else { return false }
            if playerFormat == nil || playerFormat!.sampleRate != float.format.sampleRate || playerFormat!.channelCount != float.format.channelCount {
                player.stop()
                playerFormat = float.format
                if player.engine != nil { player.removeTap(onBus: 0) }
                engine.disconnectNodeOutput(player)
                engine.connect(player, to: engine.mainMixerNode, format: float.format)
                player.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in self?.measureOutput(buffer) }
            }
            // A gap: the player ran dry while more speech was coming.
            let (gap, generation) = lock.withLock { () -> (TimeInterval?, Int) in
                defer { queuedFrames += Int(float.frameLength); emptySince = nil }
                return (emptySince.map { Date().timeIntervalSince($0) }, playback)
            }
            if let gap, gap > 0.03, gap < 5 { voiceLog(String(format: "gap of %.0f ms before the next speech", gap * 1000)) }
            if !loggedFormat { loggedFormat = true; voiceLog("speech buffers: \(buffer.format)") }
            player.scheduleBuffer(float) { [weak self] in
                guard let self else { return }
                self.lock.withLock {
                    guard self.playback == generation else { return }
                    self.queuedFrames -= Int(float.frameLength)
                    if self.queuedFrames == 0 { self.emptySince = Date() }
                }
                played()
            }
            // A stopped engine (a call, a route change) plays the waiting speech once it starts again.
            if engine.isRunning, !player.isPlaying { player.play() }
            return true
        }
        if !scheduled { played() }
    }

    var isPlaying: Bool { lock.withLock { queuedFrames > 0 } }

    /// Stops Umpi's speech at once; call from the queue that plays it, so it cannot race a `play` under way.
    func stopPlayback() {
        control.sync {
            lock.withLock { playback += 1; queuedFrames = 0; emptySince = nil }
            player.stop()
        }
    }

    /// A reply ended: the silence before the next one is not a gap.
    func replyEnded() { lock.withLock { emptySince = nil } }

    private func measureOutput(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return }
        var sum: Float = 0
        for i in 0..<Int(buffer.frameLength) { sum += data[0][i] * data[0][i] }
        let db = 10 * log10(sum / Float(buffer.frameLength) + 1e-10)
        onEvent?(.level(min(1, max(0, (db + 50) / 40))))
    }

    /// A float copy that stays valid after the synthesizer reuses its buffer.
    static func floatCopy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let float = floatBuffer(buffer) else { return nil }
        return float === buffer ? (buffer.copy() as? AVAudioPCMBuffer) : float
    }

    /// Channel 0 alone, as float: the echo-cancelled voice. The same buffer when it already is one float channel.
    static func firstChannel(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let source = buffer.format
        if source.channelCount == 1, source.commonFormat == .pcmFormatFloat32, !source.isInterleaved { return buffer }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: source.sampleRate, channels: 1, interleaved: false),
              let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength), let target = out.floatChannelData?[0] else { return nil }
        out.frameLength = buffer.frameLength
        let n = Int(buffer.frameLength), stride = source.isInterleaved ? Int(source.channelCount) : 1
        if let floats = buffer.floatChannelData { for i in 0..<n { target[i] = floats[0][i * stride] } }
        else if let ints = buffer.int16ChannelData { for i in 0..<n { target[i] = Float(ints[0][i * stride]) / 32_768 } }
        else { return nil }
        return out
    }

    /// The synthesizer's buffers can be 16-bit; the player takes float.
    static func floatBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if buffer.format.commonFormat == .pcmFormatFloat32, !buffer.format.isInterleaved { return buffer }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: buffer.format.sampleRate, channels: 1, interleaved: false),
              let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength), let target = out.floatChannelData?[0] else { return nil }
        out.frameLength = buffer.frameLength
        let n = Int(buffer.frameLength), channels = Int(buffer.format.channelCount)
        if let ints = buffer.int16ChannelData {
            let stride = buffer.format.isInterleaved ? channels : 1
            for i in 0..<n { target[i] = Float(ints[0][i * stride]) / 32_768 }
        } else if let floats = buffer.floatChannelData {
            let stride = buffer.format.isInterleaved ? channels : 1
            for i in 0..<n { target[i] = floats[0][i * stride] }
        } else { return nil }
        return out
    }
}

/// Finds the owner's voice by time, not by buffer: CoreAudio can deliver the microphone in pieces of about 10 ms,
/// 20 ms, or 100 ms, and the same sound must give the same answer. The audio is measured in 20 ms steps (shorter at a
/// buffer's end); each step's length counts, and the last moments are kept to judge speech against a short click.
struct VoiceActivity {
    /// One measured step: how long it was, and whether it was loud enough to be a voice.
    private var steps: [(seconds: Double, voiced: Bool)] = []
    private var kept = 0.0
    /// The room's noise level. It follows quiet quickly and loud slowly.
    private(set) var floorDB: Float = -60
    /// Sound heard in the current turn, and quiet since the owner last spoke, in seconds.
    private(set) var heard = 0.0
    private(set) var quiet = 0.0

    /// How much recent audio is kept.
    static let window = 0.4
    /// Speech needs this much voiced time within the last `speechWindow`; a click or a short knock has less.
    static let speechWindow = 0.1
    static let speechNeeded = 0.04
    /// The owner starts a turn: this much voiced time within the last `startWindow`.
    static let startWindow = 0.24
    static let startNeeded = 0.16
    /// Over Umpi's voice, more is needed before checking for words.
    static let cutInWindow = 0.3
    static let cutInNeeded = 0.2
    /// The length of one measured step.
    static let step = 0.02

    struct Sound: Equatable {
        /// The buffer's length, and how much of it was voiced, in seconds.
        var seconds: Double
        var voiced: Double
        var loudest: Float
        /// The owner is speaking now: enough voiced time within the last `speechWindow`.
        var speaking: Bool
    }

    /// Measures one buffer of the microphone. `strict` while Umpi speaks, so its echo is not taken for the owner.
    mutating func analyze(_ samples: UnsafeBufferPointer<Float>, rate: Double, strict: Bool, muted: Bool) -> Sound {
        let stepFrames = max(1, Int(rate * Self.step))
        var loudest: Float = -100, voicedSeconds = 0.0
        var start = 0
        while start < samples.count {
            let end = min(samples.count, start + stepFrames)
            var sum: Float = 0
            for i in start..<end { sum += samples[i] * samples[i] }
            let db = 10 * log10(sum / Float(end - start) + 1e-10)
            loudest = max(loudest, db)
            let seconds = Double(end - start) / rate
            // The floor moves by the same amount per second whatever the step: 30% (quieter) or 0.3% (louder) per 20 ms.
            let speed = db < floorDB ? 0.3 : 0.003
            floorDB += Float(1 - pow(1 - speed, seconds / Self.step)) * (db - floorDB)
            // A noisy room (a fan, a Mac's keyboard) may sit well above a quiet phone's floor.
            floorDB = min(max(floorDB, -75), -25)
            let voiced = !muted && db > max(floorDB + (strict ? 18 : 10), strict ? -40 : -50)
            add(seconds: seconds, voiced: voiced)
            if voiced { voicedSeconds += seconds }
            start = end
        }
        return Sound(seconds: Double(samples.count) / rate, voiced: voicedSeconds, loudest: loudest,
                     speaking: has(Self.speechNeeded, inLast: Self.speechWindow))
    }

    /// Adds a measured step.
    mutating func add(seconds: Double, voiced: Bool) {
        steps.append((seconds, voiced))
        kept += seconds
        while let first = steps.first, kept - first.seconds >= Self.window { kept -= first.seconds; steps.removeFirst() }
    }

    /// Voiced time within the last `seconds` of audio; a step only partly inside counts for its part inside.
    func voiced(inLast seconds: Double) -> Double {
        var left = seconds, total = 0.0
        for step in steps.reversed() where left > 1e-9 {
            let part = min(step.seconds, left)
            if step.voiced { total += part }
            left -= part
        }
        return total
    }

    func has(_ needed: Double, inLast seconds: Double) -> Bool { voiced(inLast: seconds) >= needed - 1e-6 }

    /// The owner started talking (while waiting for them).
    var started: Bool { has(Self.startNeeded, inLast: Self.startWindow) }
    /// Loud enough over Umpi's voice to check for words.
    var cutsIn: Bool { has(Self.cutInNeeded, inLast: Self.cutInWindow) }

    /// Forgets the recent steps, so the next decision is made on new audio only.
    mutating func clearRecent() { steps.removeAll(); kept = 0 }

    /// A new turn: heard and quiet time start from zero.
    mutating func startTurn() { heard = 0; quiet = 0 }

    /// Counts a buffer of the turn: quiet grows while the owner is not speaking and goes back to zero when they are.
    mutating func track(_ sound: Sound) {
        heard += sound.seconds
        quiet = sound.speaking ? 0 : quiet + sound.seconds
    }
}

struct VoiceError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
